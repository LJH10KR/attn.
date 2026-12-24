"use client";

import { splitNoticeLinks } from "@/lib/notice/notice-format";

/** 공지 본문 — 글자로만(HTML 해석 없음), 줄바꿈 유지, `http`·`https` 주소만 새 창 링크 */
export function NoticeBody({ body }: { body: string }) {
  return (
    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground" data-notice-body>
      {splitNoticeLinks(body).map((part, i) =>
        part.kind === "link" ? (
          <a
            key={i}
            href={part.value}
            target="_blank"
            rel="noopener noreferrer"
            className="break-all text-sky-700 underline underline-offset-2 dark:text-sky-300"
          >
            {part.value}
          </a>
        ) : (
          part.value
        ),
      )}
    </p>
  );
}
