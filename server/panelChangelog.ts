export const PANEL_CHANGELOG_VERSION = /^v?\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i;
const versionHeading = /^##[ \t]+\[v?(\d+\.\d+\.\d+(?:-[\da-z.-]+)?)\]/im;

export function hasPanelChangelogEntries(markdown: string) {
  return versionHeading.test(markdown);
}

export function getPanelChangelogEntry(markdown: string, version: string) {
  const sections = markdown.replace(/\r\n/g, "\n").split(/^(?=##[ \t]+\[(?:Unreleased|v?\d+\.\d+\.\d+(?:-[\da-z.-]+)?)\])/im);
  for (const section of sections) {
    const heading = section.match(versionHeading);
    if (heading?.[1]?.toLowerCase() !== version.toLowerCase()) continue;
    const lineEnd = section.indexOf("\n");
    return lineEnd >= 0 && section.slice(lineEnd + 1).trim() ? section.trim() : null;
  }
  return null;
}
