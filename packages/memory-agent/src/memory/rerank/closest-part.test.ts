import { describe, expect, it } from "vite-plus/test";
import { closestPart } from "./closest-part.ts";

const note = "앞부분은 다른 작업을 적은 메모입니다. ";
const filler = note.repeat(20);

describe("closestPart", () => {
  it.each([
    {
      script: "Hangul, past the particles",
      opening: note,
      sentence: "검색을 재정렬하는 시간은 1초였다. ",
      question: "재정렬 시간이 얼마나 걸리나",
    },
    {
      script: "Latin, past another ending",
      opening: "This opening is a note about some other work. ",
      sentence: "Reranked searches took one second. ",
      question: "how long does reranking a search take",
    },
    {
      script: "Latin with accents",
      opening: "Diese Notiz am Anfang ist aus einer anderen Arbeit. ",
      sentence: "Die Prüfung der Schlüssel dauerte zwölf Sekunden. ",
      question: "Schlüsselprüfung",
    },
    {
      script: "Cyrillic",
      opening: "В начале заметка о совсем другой работе. ",
      sentence: "Сортировка результатов заняла секунду. ",
      question: "сколько времени идёт сортировка",
    },
    {
      script: "Japanese, no spaces",
      opening: "冒頭は別の作業について書いたメモです。",
      sentence: "検索結果の並べ替えには一秒かかった。",
      question: "並べ替えの時間は",
    },
    {
      script: "Chinese, no spaces",
      opening: "开头是关于另一项工作的笔记。",
      sentence: "重新排序搜索结果用了一秒。",
      question: "排序要多久",
    },
  ])("finds the part that shares the most: $script", ({ opening, sentence, question }) => {
    const text = opening.repeat(20) + sentence + opening.repeat(20);
    const readPart = closestPart(question)(text, 80).slice(0, 80);
    expect(readPart).toContain(sentence.trim().slice(0, 12));
  });

  it("reads the part with the most terms, however often another repeats one", () => {
    const text = `검색 검색 검색 설정. ${filler}\n검색 서버에서 EADDRINUSE 오류가 났다. ${filler}`;
    const readPart = closestPart("검색 EADDRINUSE")(text, 60).slice(0, 60);
    expect(readPart).toContain("EADDRINUSE");
  });

  it("starts at the sentence that holds the match, not before it", () => {
    const other = "Another piece of work is noted here. ";
    const text = `${other.repeat(10)}Reranked searches took one second. ${other.repeat(10)}`;
    expect(closestPart("reranked searches")(text, 80)).toBe(text.slice(text.indexOf("Reranked")));
  });

  it("counts from the text's own letters where lower case is longer", () => {
    const text = `${"İİİİ. ".repeat(40)}Sıralama bir saniye sürdü. ${"İİİİ. ".repeat(40)}`;
    expect(closestPart("sıralama kaç saniye")(text, 60)).toBe(text.slice(text.indexOf("Sıralama")));
  });

  it("keeps the beginning of a text that shares nothing, and a short text whole", () => {
    const closestTo = closestPart("전혀 상관없는 질문");
    expect(closestTo(filler, 60)).toBe(filler);
    expect(closestTo("짧은 글", 60)).toBe("짧은 글");
  });
});
