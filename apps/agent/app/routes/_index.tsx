import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Link } from "react-router";

export function meta() {
  return [
    { title: t`Context Agent 엔진` },
    { name: "description", content: t`Context Agent 백엔드 엔진이 실행 중입니다.` },
  ];
}

export default function EngineStatusPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center gap-4 px-6 py-16 text-foreground">
      <h1 className="text-xl font-semibold tracking-tight">
        <Trans>Context Agent 엔진</Trans>
      </h1>
      <p className="text-sm leading-6 text-muted-foreground">
        <Trans>
          대화, Goal 칸반 보드, 설정 UI는 Context Agent 데스크톱·웹 클라이언트에서 실행됩니다.
        </Trans>
      </p>
      <div className="flex items-center gap-3 text-sm">
        <Link
          to="/report"
          className="inline-flex items-center rounded-md border border-border bg-secondary px-3 py-1.5 font-medium text-secondary-foreground hover:bg-secondary/80"
        >
          <Trans>문제 제보 열기</Trans>
        </Link>
      </div>
    </main>
  );
}
