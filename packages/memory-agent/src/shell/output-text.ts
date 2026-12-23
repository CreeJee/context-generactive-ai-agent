/** What a command printed as one text: its output, then its errors. */
export const outputText = ({
  stdout,
  stderr,
}: {
  readonly stdout: string;
  readonly stderr: string;
}) =>
  stdout === "" || stderr === "" || stdout.endsWith("\n")
    ? `${stdout}${stderr}`
    : `${stdout}\n${stderr}`;
