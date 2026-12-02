import { renderToStaticMarkup } from "react-dom/server";
import { WrenchIcon } from "lucide-react";
import { describe, expect, test } from "vite-plus/test";
import { Trace, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "./trace";

const renderLine = (status?: "running" | "error" | "pending") =>
  renderToStaticMarkup(
    <Trace>
      <TraceLine status={status}>
        <TraceIcon>
          <WrenchIcon />
        </TraceIcon>
        <TraceTitle>호출</TraceTitle>
        <TraceDescription>12s</TraceDescription>
      </TraceLine>
    </Trace>,
  );

describe("TraceLine status variants", () => {
  test("running: the line poses the title to the shimmer", () => {
    const html = renderLine("running");
    expect(html).toContain('data-status="running"');
    expect(html).toContain("data-[status=running]:*:data-[slot=trace-title]:shimmer");
  });

  test("error: the line carries the destructive variants", () => {
    const html = renderLine("error");
    expect(html).toContain('data-status="error"');
    expect(html).toContain("data-[status=error]:text-destructive");
    expect(html).toContain("data-[status=error]:in-[a:hover,button:hover]:text-destructive");
  });

  test("pending: the line is dimmed", () => {
    const html = renderLine("pending");
    expect(html).toContain('data-status="pending"');
    expect(html).toContain("data-[status=pending]:opacity-60");
  });

  test("no status: no status attribute is emitted", () => {
    const html = renderLine();
    expect(html).not.toContain("data-status");
  });
});
