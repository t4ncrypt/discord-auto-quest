// Populated into the page's MAIN world before quest-code.js loads. Chrome
// serializes executeScript `func` calls without their outer closure, so the
// version must be injected as a real file instead of a function.
window.__QUEST_VERSION = "1.8.6";
