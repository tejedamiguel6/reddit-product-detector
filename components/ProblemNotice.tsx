/**
 * Says, in plain words, why comments are not being read: a rejected API key,
 * an account with no credit, a rate limit, a timeout. Without it these
 * failures only reach the console and the page just looks like it has no
 * products.
 *
 * "No AI set up yet" is left to SetupNudge, which offers the setup page.
 */

import { useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { PortalTargetContext } from '@/contexts/PortalTargetContext';
import {
  describeProblem,
  type DetectionErrorCode,
  type DetectionProblem,
} from '@/utils/providers/errors';

interface Props {
  /** The current problem, or null when detection is working */
  problem: DetectionProblem | null;
  onRetry: () => void;
}

export function ProblemNotice({ problem, onRetry }: Props) {
  const portalTarget = useContext(PortalTargetContext);
  // Dismissing hides this kind of problem until detection has worked again
  const [dismissed, setDismissed] = useState<DetectionErrorCode | null>(null);
  const [retrying, setRetrying] = useState(false);

  // Every attempt ends in a new problem object or in none
  useEffect(() => {
    setRetrying(false);
    if (!problem) setDismissed(null);
  }, [problem]);

  if (!portalTarget || !problem) return null;
  if (problem.code === 'no_provider' || problem.code === dismissed) return null;

  return createPortal(
    <div className="pd pd-notice" role="alert">
      <p className="pd-nudge-title">Product Detector could not read some comments</p>
      <p className="pd-nudge-text">{describeProblem(problem)}</p>
      <div className="pd-nudge-actions">
        <button
          className="pd-btn"
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            onRetry();
          }}
        >
          {retrying ? 'Trying…' : 'Try again'}
        </button>
        <button className="pd-btn-quiet" onClick={() => setDismissed(problem.code)}>
          Dismiss
        </button>
      </div>
    </div>,
    portalTarget
  );
}
