// Chrome's MV3 event handler only configures the toolbar. No scraping or job dispatch.
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});
