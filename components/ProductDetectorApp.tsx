import { debug } from '@/utils/log';
import { useContext, useEffect, useState, useCallback, useRef } from 'react';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import { observeContent } from '@/utils/comment-observer';
import {
  detectProducts,
  DetectionError,
  isAlreadyProcessed,
  markAsProcessed,
  unmarkAsProcessed,
  onDetectionProblem,
  resumeDetection,
  type ProductMatch,
} from '@/utils/product-detector';
import { isSelfHealing, type DetectionProblem } from '@/utils/providers/errors';
import { ProblemNotice } from './ProblemNotice';
import { HoverCard, type HoverAnchor } from './HoverCard';
import { injectHighlightStyles, setHighlightTheme } from '@/utils/highlight-styles';
import { watchPageTheme } from '@/utils/page-theme';
import { PortalTargetContext } from '@/contexts/PortalTargetContext';
import { ThreadSummaryPanel } from './ThreadSummaryPanel';
import { SetupNudge } from './SetupNudge';
import { UI_CSS } from './ui-styles';
import {
  buildThreadProducts,
  extractQuote,
  findThreadProduct,
  topPick,
  type CommentDetection,
  type ThreadProduct,
} from '@/utils/thread-products';
import type { SiteConfig } from '@/utils/site-settings';
import type { Sentiment } from '@/utils/providers/types';

interface Props {
  ctx: ContentScriptContext;
  siteConfig: SiteConfig | null;
}

interface HoverState {
  productText: string;
  category?: string;
  sentiment?: Sentiment;
  anchor: HoverAnchor;
  /** The comment the hovered name sits in */
  commentElement: Element | null;
  /** The highlighted name itself, to hand keyboard focus back to */
  source: HTMLElement;
  /** Opened with the keyboard: focus moves into the card */
  viaKeyboard: boolean;
}

export interface ScanProgress {
  done: number;
  total: number;
}

// How many comments "read the rest" hands to the model at a time. Small
// enough that progress moves and Cancel takes effect quickly.
const SCAN_GROUP_SIZE = 6;

// Pause before a card opens, so sweeping the mouse across a paragraph
// doesn't fire a card for every name on the way.
const HOVER_OPEN_DELAY_MS = 140;

// After a failure that can clear up by itself (rate limit, timeout, model
// still downloading), try again after this long, doubling up to the cap.
const RETRY_DELAY_MS = 30_000;
const RETRY_DELAY_MAX_MS = 5 * 60_000;
// How many unread comments "Try again" sends straight away, whether or not
// they are on screen, so the click always gets an answer.
const RETRY_PROBE_SIZE = 4;

/** What a screen reader says about a highlighted name */
const SENTIMENT_SPOKEN: Record<Sentiment, string> = {
  positive: 'recommended in this comment',
  negative: 'warned against in this comment',
  neutral: 'mentioned in this comment',
};

export function ProductDetectorApp({ ctx, siteConfig }: Props) {
  const [hoverState, setHoverState] = useState<HoverState | null>(null);
  // Every product detected on this page, ranked for the summary panel
  const [threadProducts, setThreadProducts] = useState<ThreadProduct[]>([]);
  // How many comments have been analysed so far (with or without products)
  const [commentsRead, setCommentsRead] = useState(0);
  // Comments found on the page but not analysed yet (not scrolled to)
  const [pendingCount, setPendingCount] = useState(0);
  // Progress of "read the rest of this page", or null when not running
  const [scan, setScan] = useState<ScanProgress | null>(null);
  const scanRunRef = useRef<{ cancelled: boolean } | null>(null);
  // Latest summary, readable from message listeners without re-subscribing
  const summaryRef = useRef({ products: threadProducts, commentsRead });
  summaryRef.current = { products: threadProducts, commentsRead };

  // What each analysed comment contributed. The summary is rebuilt from the
  // comments still attached to the document, so products from a thread the
  // user navigated away from (Reddit swaps pages without a reload) drop out.
  const resultsRef = useRef<Map<Element, CommentDetection[]>>(new Map());

  const rebuildSummary = useCallback(() => {
    const results = resultsRef.current;
    for (const element of results.keys()) {
      if (!element.isConnected) results.delete(element);
    }
    setCommentsRead(results.size);
    setThreadProducts(
      buildThreadProducts(
        [...results].map(([element, detections]) => ({ element, detections }))
      )
    );
  }, []);

  /**
   * Record one comment's detections: each product once per comment, with the
   * sentence that names it.
   */
  const registerComment = useCallback(
    (element: Element, fullText: string, matches: ProductMatch[]) => {
      const seen = new Set<string>();
      const detections: CommentDetection[] = [];
      for (const match of matches) {
        const key = match.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        detections.push({
          name: match.name,
          category: match.category,
          sentiment: match.sentiment ?? 'neutral',
          quote: extractQuote(fullText, match.startIndex, match.endIndex),
        });
      }
      resultsRef.current.set(element, detections);
      rebuildSummary();
    },
    [rebuildSummary]
  );

  // In-page navigation (Reddit, Product Hunt): the old thread's comments are
  // removed a moment after the URL changes, so rebuild now and again shortly.
  useEffect(() => {
    let lastPath = window.location.pathname;
    let timer: number | undefined;
    // The listener lives as long as the content script, which can outlive
    // this component (the site can be switched off and on again).
    let disposed = false;
    ctx.addEventListener(window, 'wxt:locationchange', () => {
      if (disposed || window.location.pathname === lastPath) return;
      lastPath = window.location.pathname;
      setHoverState(null);
      if (scanRunRef.current) scanRunRef.current.cancelled = true;
      rebuildSummary();
      window.clearTimeout(timer);
      timer = window.setTimeout(rebuildSummary, 1500);
    });
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [ctx, rebuildSummary]);

  const hoverTimeoutRef = useRef<number | null>(null);
  const hoverOpenRef = useRef<number | undefined>(undefined);
  const hoverVisibleRef = useRef(false);
  hoverVisibleRef.current = hoverState !== null;
  const hoverRef = useRef<HoverState | null>(null);
  hoverRef.current = hoverState;

  /**
   * Close the card. With `returnFocus`, keyboard focus goes back to the
   * highlighted name, so Tab carries on from where the reader was.
   */
  const closeHover = useCallback((returnFocus: boolean) => {
    const current = hoverRef.current;
    setHoverState(null);
    if (returnFocus && current?.source.isConnected) {
      current.source.focus({ preventScroll: true });
    }
  }, []);

  // The card is pinned to the viewport, so it would drift away from its
  // name while scrolling. Close it instead.
  useEffect(() => {
    if (!hoverState) return;
    const close = () => closeHover(hoverRef.current?.viaKeyboard ?? false);
    window.addEventListener('scroll', close, { passive: true, capture: true });
    return () => window.removeEventListener('scroll', close, { capture: true });
  }, [hoverState !== null, closeHover]);

  // Tell assistive technology which name's card is open
  const hoverSource = hoverState?.source;
  useEffect(() => {
    if (!hoverSource) return;
    hoverSource.setAttribute('aria-expanded', 'true');
    return () => hoverSource.setAttribute('aria-expanded', 'false');
  }, [hoverSource]);

  const processingRef = useRef<Set<Element>>(new Set());
  const intersectionObserverRef = useRef<IntersectionObserver | null>(null);
  // Comments found but not analysed yet. Includes the ones in failedRef.
  const pendingElementsRef = useRef<Set<Element>>(new Set());
  // Comments the AI could not analyse (provider error). They stay unread
  // and are not watched for scrolling, so a failing provider is not called
  // again for every comment that comes into view.
  const failedRef = useRef<Set<Element>>(new Set());
  // The current provider problem, or null when detection is working
  const [problem, setProblem] = useState<DetectionProblem | null>(null);
  const retryDelayRef = useRef(RETRY_DELAY_MS);

  // Clear hover with a small delay (allows moving to the card)
  const clearHoverWithDelay = useCallback(() => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
    }
    hoverTimeoutRef.current = window.setTimeout(() => {
      setHoverState(null);
    }, 150);
  }, []);

  // Cancel the clear timeout (when entering card or highlight)
  const cancelClearHover = useCallback(() => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
      hoverTimeoutRef.current = null;
    }
  }, []);

  /**
   * Highlight products in a text node based on matches
   */
  const highlightProducts = useCallback(
    (textNode: Text, matches: ProductMatch[]) => {
      if (matches.length === 0) return;

      // Ensure styles are injected
      injectHighlightStyles();

      const text = textNode.textContent || '';
      const fragment = document.createDocumentFragment();
      let lastIndex = 0;

      // Sort matches by startIndex
      const sortedMatches = [...matches].sort((a, b) => a.startIndex - b.startIndex);

      for (const match of sortedMatches) {
        // Add text before this match
        if (match.startIndex > lastIndex) {
          fragment.appendChild(
            document.createTextNode(text.slice(lastIndex, match.startIndex))
          );
        }

        // Create the highlight span
        const span = document.createElement('span');
        span.className = 'pd-highlight';
        if (match.sentiment === 'positive') span.classList.add('pd-positive');
        if (match.sentiment === 'negative') span.classList.add('pd-negative');
        span.textContent = match.name;
        span.dataset.productName = match.name;
        if (match.category) {
          span.dataset.productCategory = match.category;
        }

        // Keyboard and screen-reader access: the name is a button that
        // opens its card. The underline style alone carries the sentiment
        // for sighted readers, so say it in words here.
        span.tabIndex = 0;
        span.setAttribute('role', 'button');
        span.setAttribute('aria-haspopup', 'dialog');
        span.setAttribute('aria-expanded', 'false');
        span.setAttribute(
          'aria-label',
          `${match.name}, ${SENTIMENT_SPOKEN[match.sentiment ?? 'neutral']}. Show product details`
        );

        const show = (viaKeyboard: boolean) => {
          const rect = span.getBoundingClientRect();
          setHoverState({
            productText: match.name,
            category: match.category,
            sentiment: match.sentiment,
            anchor: { left: rect.left, top: rect.top, bottom: rect.bottom },
            commentElement: span.closest('[data-rpd-scanned]'),
            source: span,
            viaKeyboard,
          });
        };

        const showFromKeyboard = () => {
          window.clearTimeout(hoverOpenRef.current);
          cancelClearHover();
          show(true);
        };

        // Add hover listeners
        span.addEventListener('mouseenter', () => {
          cancelClearHover();
          window.clearTimeout(hoverOpenRef.current);
          // Already showing a card: switch straight away. Otherwise wait a beat.
          if (hoverVisibleRef.current) show(false);
          else hoverOpenRef.current = window.setTimeout(() => show(false), HOVER_OPEN_DELAY_MS);
        });

        span.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            // Keep the host site's own shortcuts from firing as well
            event.preventDefault();
            event.stopPropagation();
            showFromKeyboard();
          } else if (event.key === 'Escape' && hoverRef.current?.source === span) {
            event.stopPropagation();
            closeHover(false);
          }
        });

        // Screen readers activate a button with a synthetic click (detail 0)
        span.addEventListener('click', (event) => {
          if (event.detail === 0) showFromKeyboard();
        });

        span.addEventListener('mouseleave', () => {
          window.clearTimeout(hoverOpenRef.current);
          clearHoverWithDelay();
        });

        fragment.appendChild(span);
        lastIndex = match.endIndex;
      }

      // Add remaining text after last match
      if (lastIndex < text.length) {
        fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
      }

      // Replace the text node
      textNode.parentNode?.replaceChild(fragment, textNode);
    },
    [cancelClearHover, clearHoverWithDelay, closeHover]
  );

  /**
   * Process a content element to find and highlight products
   */
  const processContent = useCallback(
    async (element: Element) => {
      if (isAlreadyProcessed(element)) return;
      if (processingRef.current.has(element)) return;

      processingRef.current.add(element);
      markAsProcessed(element);

      // Get all text content from the element
      const fullText = element.textContent || '';

      if (fullText.trim().length < 20) {
        processingRef.current.delete(element);
        return;
      }

      debug('[Product Detector] Processing content:', fullText.slice(0, 80) + '...');

      try {
        // Call AI to detect products in the full text
        const matches = await detectProducts(fullText);

        // The comment may have been removed while the model was working
        if (!element.isConnected) return;

        // Feed the thread summary (counts each product once per comment)
        registerComment(element, fullText, matches);

        if (matches.length > 0) {
          debug('[Product Detector] AI found products:', matches.map(m => m.name));

          // Walk through text nodes and highlight matches
          const walker = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT,
            null
          );

          const textNodes: Text[] = [];
          while (walker.nextNode()) {
            textNodes.push(walker.currentNode as Text);
          }

          // For each text node, find which matches apply to it
          let textOffset = 0;
          for (const textNode of textNodes) {
            const nodeText = textNode.textContent || '';
            const nodeStart = textOffset;
            const nodeEnd = textOffset + nodeText.length;

            // Find matches that fall within this text node
            const nodeMatches: ProductMatch[] = [];
            for (const match of matches) {
              if (match.startIndex >= nodeStart && match.endIndex <= nodeEnd) {
                // Adjust indices to be relative to this text node
                nodeMatches.push({
                  ...match,
                  startIndex: match.startIndex - nodeStart,
                  endIndex: match.endIndex - nodeStart,
                });
              }
            }

            if (nodeMatches.length > 0) {
              highlightProducts(textNode, nodeMatches);
            }

            textOffset = nodeEnd;
          }
        }
      } catch (error) {
        if (error instanceof DetectionError) {
          // The AI could not analyse it, which is not the same as "no
          // products": leave the comment unread so it is tried again.
          unmarkAsProcessed(element);
          if (element.isConnected) {
            failedRef.current.add(element);
            pendingElementsRef.current.add(element);
            setPendingCount(pendingElementsRef.current.size);
          }
        } else {
          console.error('[Product Detector] Error processing content:', error);
        }
      } finally {
        processingRef.current.delete(element);
      }
    },
    [highlightProducts, registerComment]
  );

  /**
   * Handle newly found content elements - queue them for viewport detection
   */
  const onContentFound = useCallback(
    (elements: Element[]) => {
      const observer = intersectionObserverRef.current;
      if (!observer) return;

      for (const element of elements) {
        // Skip if already processed or pending
        if (isAlreadyProcessed(element) || pendingElementsRef.current.has(element)) {
          continue;
        }
        // Add to pending and observe for visibility
        pendingElementsRef.current.add(element);
        observer.observe(element);
      }
      setPendingCount(pendingElementsRef.current.size);
    },
    []
  );

  /**
   * Analyse every comment on the page that hasn't been scrolled to yet, a
   * few at a time, so the summary covers the whole loaded thread.
   */
  const scanRest = useCallback(async () => {
    if (scanRunRef.current) return;
    const run = { cancelled: false };
    scanRunRef.current = run;
    // Asking to read the rest is also asking to try again after a failure
    resumeDetection();

    const pending = pendingElementsRef.current;
    const elements = [...pending].filter((el) => el.isConnected);
    setScan({ done: 0, total: elements.length });

    for (let i = 0; i < elements.length && !run.cancelled; i += SCAN_GROUP_SIZE) {
      const group = elements.slice(i, i + SCAN_GROUP_SIZE);
      for (const element of group) {
        intersectionObserverRef.current?.unobserve(element);
        pending.delete(element);
        failedRef.current.delete(element);
      }
      await Promise.all(group.map(processContent));
      if (!run.cancelled) {
        setScan({ done: Math.min(i + SCAN_GROUP_SIZE, elements.length), total: elements.length });
      }
      setPendingCount(pending.size);
    }

    if (scanRunRef.current === run) scanRunRef.current = null;
    setScan(null);
  }, [processContent]);

  const cancelScan = useCallback(() => {
    if (scanRunRef.current) scanRunRef.current.cancelled = true;
    scanRunRef.current = null;
    setScan(null);
  }, []);

  // Follow the state of detection. Any failure stops reading ahead: the
  // remaining comments would only fail the same way.
  useEffect(() => {
    resumeDetection(); // a fresh start when the site is switched back on
    return onDetectionProblem((next) => {
      setProblem(next);
      if (next) cancelScan();
    });
  }, [cancelScan]);

  /**
   * Try the comments that could not be analysed again. A few go to the AI
   * straight away, so there is an answer even if none is on screen; the rest
   * are picked up as they scroll into view.
   */
  const retryFailed = useCallback(() => {
    resumeDetection();
    const observer = intersectionObserverRef.current;
    const waiting = [...failedRef.current].filter((el) => el.isConnected);
    for (const el of failedRef.current) {
      if (!el.isConnected) pendingElementsRef.current.delete(el);
    }
    failedRef.current.clear();

    if (waiting.length === 0) {
      // Nothing left to retry (the thread was navigated away from)
      setProblem(null);
    }
    waiting.forEach((el, i) => {
      if (i < RETRY_PROBE_SIZE) {
        pendingElementsRef.current.delete(el);
        processContent(el);
      } else {
        observer?.observe(el);
      }
    });
    setPendingCount(pendingElementsRef.current.size);
  }, [processContent]);

  // While there is a problem, try again when something suggests it may be
  // fixed: the settings changed, the reader came back to this tab (perhaps
  // from fixing it), or, for problems that pass on their own, time went by.
  useEffect(() => {
    if (!problem) {
      retryDelayRef.current = RETRY_DELAY_MS;
      return;
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible') retryFailed();
    };
    document.addEventListener('visibilitychange', onVisibility);

    const onStorage = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && ('byokConfig' in changes || 'preferredProvider' in changes)) {
        retryFailed();
      }
    };
    browser.storage.onChanged.addListener(onStorage);

    let timer: number | undefined;
    if (isSelfHealing(problem.code)) {
      const delay = retryDelayRef.current;
      retryDelayRef.current = Math.min(delay * 2, RETRY_DELAY_MAX_MS);
      timer = window.setTimeout(() => {
        // A hidden tab waits for the reader to come back instead
        if (document.visibilityState === 'visible') retryFailed();
      }, delay);
    }

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      browser.storage.onChanged.removeListener(onStorage);
      window.clearTimeout(timer);
    };
  }, [problem, retryFailed]);

  // Let the toolbar popup show what was found on this page
  useEffect(() => {
    const listener = (
      message: { type?: string },
      _sender: unknown,
      sendResponse: (response: unknown) => void
    ) => {
      if (message?.type !== 'GET_PAGE_SUMMARY') return;
      const products = summaryRef.current.products;
      sendResponse({
        productCount: products.length,
        commentsRead: summaryRef.current.commentsRead,
        topPick: topPick(products)?.name ?? null,
      });
    };
    browser.runtime.onMessage.addListener(listener);
    return () => browser.runtime.onMessage.removeListener(listener);
  }, []);

  // Set up the IntersectionObserver for lazy processing
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const element = entry.target;
            // Stop observing this element
            observer.unobserve(element);
            pendingElementsRef.current.delete(element);
            // Process it now that it's visible
            processContent(element);
          }
        }
        setPendingCount(pendingElementsRef.current.size);
      },
      {
        // Start processing slightly before element enters viewport
        rootMargin: '100px 0px',
        threshold: 0,
      }
    );

    intersectionObserverRef.current = observer;

    return () => {
      observer.disconnect();
      intersectionObserverRef.current = null;
    };
  }, [processContent]);

  // Set up the content observer
  useEffect(() => {
    const observer = observeContent(ctx, siteConfig, onContentFound);

    return () => {
      observer.disconnect();
    };
  }, [ctx, siteConfig, onContentFound]);

  // Match the host page: light or dark, and follow it if the page switches
  const portalTarget = useContext(PortalTargetContext);
  useEffect(() => {
    const root = portalTarget?.getRootNode();
    const host = root instanceof ShadowRoot ? root.host : null;
    return watchPageTheme((theme) => {
      host?.setAttribute('data-pd-theme', theme);
      setHighlightTheme(theme);
    });
  }, [portalTarget]);

  // Clean up timeout on unmount
  useEffect(() => {
    return () => {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
      }
      window.clearTimeout(hoverOpenRef.current);
    };
  }, []);

  return (
    <>
      <style>{UI_CSS}</style>
      <SetupNudge />
      <ProblemNotice problem={problem} onRetry={retryFailed} />
      {hoverState && (
        <HoverCard
          anchor={hoverState.anchor}
          productText={hoverState.productText}
          category={hoverState.category}
          sentiment={hoverState.sentiment}
          threadProduct={findThreadProduct(threadProducts, hoverState.productText)}
          commentElement={hoverState.commentElement}
          autoFocus={hoverState.viaKeyboard}
          onClose={closeHover}
          onMouseEnter={cancelClearHover}
          onMouseLeave={clearHoverWithDelay}
        />
      )}
      <ThreadSummaryPanel
        products={threadProducts}
        commentsRead={commentsRead}
        pendingCount={pendingCount}
        scan={scan}
        onScanRest={scanRest}
        onCancelScan={cancelScan}
      />
    </>
  );
}
