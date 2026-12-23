export function outputOmissionNotice(
  description: string,
  length: number,
  contentID: string,
): string {
  return `<tool-output-omission-notice>
${description}

Output Length: ${length} characters
Content ID: ${contentID}
</tool-output-omission-notice>`;
}

export function missingOmissionMessage(contentID: string): string {
  return `No omitted content found for Content ID: ${contentID}`;
}

export function prunedOmissionMessage(contentID: string): string {
  return (
    `Omitted content ${contentID} was pruned by retention limits and is no longer on disk. `
    + "Re-read the file or re-run the command that produced it."
  );
}
