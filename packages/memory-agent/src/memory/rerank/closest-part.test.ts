import { describe, expect, it } from "vite-plus/test";
import { closestPart } from "./closest-part.ts";

const filler = "앞부분은 다른 작업을 적은 메모입니다. ".repeat(20);

describe("closestPart", () => {
  it("gives the part that shares the most with the question", () => {
    const text = `${filler}\n검색을 재정렬하는 시간은 1초였다. ${"끝부분도 메모입니다. ".repeat(20)}`;
    const part = closestPart({ question: "재정렬 시간이 얼마나 걸리나", texts: [text, filler] });
    expect(part(text, 60).slice(0, 60)).toContain("재정렬하는 시간");
  });

  it("weighs a word few texts hold over one that all of them hold", () => {
    const text = `검색 검색 설정. ${filler}\nEADDRINUSE 오류가 났다. ${filler}`;
    const part = closestPart({
      question: "검색 EADDRINUSE",
      texts: [text, "검색 기록", "검색 순서", "검색 속도"],
    });
    expect(part(text, 60).slice(0, 60)).toContain("EADDRINUSE");
  });

  it("keeps the beginning of a text that shares nothing, and a short text whole", () => {
    const part = closestPart({ question: "전혀 상관없는 질문", texts: [filler, "짧은 글"] });
    expect(part(filler, 60)).toBe(filler);
    expect(part("짧은 글", 60)).toBe("짧은 글");
  });
});
