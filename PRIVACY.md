# Privacy Policy: Product Detector

**Last updated: December 10, 2026**

Product Detector is a Chrome extension that finds the products people mention in forum comments on Reddit, Hacker News, Product Hunt and any site you add, and shows who recommends them and who warns against them.

## The short version

There is no Product Detector server, account, analytics or tracking. The developer never receives any of your data. By default nothing you read leaves your computer. Two optional features send some text to a service you choose, using your own key. Both are described below.

## What the extension reads

On sites you have switched on, the extension reads the text of comments on the page to find product names. It does not run on other sites.

## What leaves your browser

**With Chrome's built-in AI (the default): nothing.** Comments are analysed on your computer.

**If you add your own AI key:** the text of comments is sent over HTTPS directly from your browser to the provider you pick (OpenAI, Anthropic or Google), along with your key. That provider's privacy policy applies.

**If you add a Serper.dev key for product pictures (off by default):** when you open a product's card, the product's name, its category and the forum topic (such as the subreddit name) are sent over HTTPS to Serper.dev, along with your key. The picture is then loaded from the website that hosts it, which sees a normal image request from your browser.

**Links you click:** shopping links open a search on Amazon or Google containing the product's name and category. Nothing is sent unless you click.

## What is stored

- **In your browser:** your settings and API keys, and a cache of results so the same comment is not analysed twice. Cached results are used for up to 7 days. Comments are stored as a fingerprint (hash), not as text.
- **In Chrome sync, if you have it turned on:** your list of sites, so it follows you between computers. Google handles that sync.

Removing the extension removes what it stored in your browser.

## What the developer collects

Nothing. Data is never sold, never used for advertising or credit decisions, and never read by the developer.

Product Detector's use of information complies with the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), including the Limited Use requirements.

## Permissions

Access is limited to reddit.com, news.ycombinator.com and producthunt.com. If you add another site, Chrome asks you to approve that one site. Removing the site gives the access back.

## Affiliate links

There are none. Shopping links are plain searches.

## Changes and contact

Changes will be posted on this page with a new date. Questions: [open an issue on GitHub](https://github.com/tejedamiguel6/reddit-product-detector/issues).
