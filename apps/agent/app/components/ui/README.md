# ui

## Overview

`apps/agent/app/components/ui`는 agent 앱 프론트엔드가 공유하는 shadcn 스타일 디자인 시스템 프리미티브 모음이다. shadcn→ui-sdk 전환이 두 단계 진행됐다: 1:1 대응 22개(button, input, textarea, switch, select, combobox, command, dialog, alert-dialog, dropdown-menu, tabs, tooltip, hover-card, popover, collapsible, toggle, field, label, separator, scroll-area, progress, sheet)는 `@ui-sdk/react` 배포 컴포넌트(0.1.0-beta.23 exact pin)로 교체됐고, 채팅 도메인 5개(message, bubble, trace, code-block, message-scroller)는 ui-sdk 기반 자작 구현이다(message-scroller는 @ui-sdk/react Scroll Area, 나머지는 ui-sdk 관례 이식 — 경로 결정은 docs/decisions.md 기록을 따른다). 나머지(부분 대응 6개 — toggle-group, button-group, attachment, prompt-input, input-group, sidebar — 와 레이아웃·장식 10개)는 아직 `@base-ui/react`를 감싼다. 모두 `class-variance-authority`의 variant와 `cn` 클래스 병합으로 Tailwind 스타일을 입힌다. 각 컴포넌트는 `data-slot` 속성을 달아 서로의 CSS 선택자로 레이아웃을 조정한다. 도메인 로직이나 데이터 접근 없이 순수 표현 계층을 이룬다. 위쪽 앱 컴포넌트는 `~/components/ui/<name>` 경로로 가져다 쓴다.

## Interface

- `Button`, `buttonVariants` — `@ui-sdk/react/button` 래퍼다(1:1 대응 22개 중 하나로 교체, 공개 API 변경 없음). variant는 default/outline/secondary/ghost/ghost-muted/destructive/link이고, size는 default/xs/sm/lg/icon/icon-xs/icon-sm/icon-lg이다. attachment, dialog, sheet, input-group가 의존한다
- `Badge`, `badgeVariants` — `useRender` 기반 span 배지다. `render` prop으로 태그를 바꿀 수 있다
- `Alert`, `AlertTitle`, `AlertDescription`, `AlertAction` — `role="alert"` 알림 박스다. variant는 default/destructive이다
- `AlertDialog`, `AlertDialogTrigger`, `AlertDialogContent`, `AlertDialogHeader`, `AlertDialogFooter`, `AlertDialogMedia`, `AlertDialogTitle`, `AlertDialogDescription`, `AlertDialogAction`, `AlertDialogCancel`, `AlertDialogOverlay`, `AlertDialogPortal` — `@ui-sdk/react/alert-dialog` 래퍼다(2026-12-05 교체). 되돌릴 수 없는 동작을 확인받는다. `AlertDialogContent`의 size는 default/sm이다. `AlertDialogAction`은 평문 Button이 아니라 `value="confirm"`을 받는 `AlertDialogClose` 파트다(onOpenChange로 다이얼로그를 닫는다). `AlertDialogPortal`은 자체로는 아무 것도 더하지 않고 children만 렌더하는 API-호환 통과 컴포넌트다(ui-sdk가 top layer에 직접 렌더한다)
- `Sidebar` 계열(`SidebarProvider`, `SidebarHeader`, `SidebarContent`, `SidebarFooter`, `SidebarGroup`, `SidebarGroupLabel`, `SidebarGroupAction`, `SidebarGroupContent`, `SidebarMenu`, `SidebarMenuItem`, `SidebarMenuButton`, `SidebarMenuAction`, `SidebarMenuBadge`, `SidebarMenuSkeleton`, `SidebarMenuSub*`, `SidebarInset`, `SidebarInput`, `SidebarRail`, `SidebarSeparator`, `SidebarTrigger`, `useSidebar`) — 접히는 앱 사이드바다. 넓은 화면에서는 offcanvas로 접히고 ⌘B/Ctrl+B로 토글한다. 768px 미만에서는 `Sheet`로 열린다
- `Skeleton` — 불러오는 중인 자리를 채우는 `animate-pulse` 블록이다
- `Progress`, `ProgressTrack`, `ProgressIndicator`, `ProgressLabel`, `ProgressValue` — `@ui-sdk/react/progress` 래퍼다(1:1 대응 22개 중 하나로 교체, 공개 API 변경 없음). `Progress`는 `value`·`max`를 받아 트랙과 막대를 직접 그린다
- `Toggle`, `toggleVariants` — 눌림 상태를 가진 `@ui-sdk/react/toggle` 버튼이다(1:1 대응 22개 중 하나로 교체, 공개 API 변경 없음). variant는 default/outline, size는 default/sm/lg이다
- `ToggleGroup`, `ToggleGroupItem` — Base UI ToggleGroup 래퍼다. `multiple`이 없으면 하나만 눌린다. `spacing={0}`이면 붙은 세그먼트 모양이 된다
- `ButtonGroup`, `ButtonGroupText`, `ButtonGroupSeparator`, `buttonGroupVariants` — 이웃한 버튼을 `role="group"`으로 묶고 맞닿은 모서리를 지운다. 분할 버튼(동작 + 메뉴)에 쓴다
- `Message`, `MessageGroup`, `MessageAvatar`, `MessageContent`, `MessageHeader`, `MessageFooter` — 자작 유지 + ui-sdk 관례 이식이다. 채팅 메시지 한 줄의 틀이며, `align="end"`면 오른쪽에 붙고, `MessageContent` 안의 slot 요소도 오른쪽으로 민다
- `Bubble`, `BubbleGroup`, `BubbleContent`, `BubbleReactions` — 자작 유지 + ui-sdk 관례 이식이다. 말풍선이며 variant는 default/secondary/muted/tinted/outline/ghost/destructive이고, 색은 안쪽 `BubbleContent`에 입힌다. `BubbleContent`는 `@ui-sdk/react/primitive`의 `renderElement`로 그려 태그를 교체할 수 있고 `render`를 받는다
- `Trace`, `TraceLine`, `TraceIcon`, `TraceTitle`, `TraceDescription`, `TraceCollapsible`, `TraceCollapsibleTrigger`, `TraceCollapsibleContent` — 자작 유지 + ui-sdk 관례 이식이다. 에이전트가 한 일(도구 호출, 추론)을 한 줄씩 보여 준다. `TraceLine`의 `status`는 running(제목에 shimmer)/error/pending이다. 접는 행은 1:1 대응 `Collapsible`(`~/components/ui/collapsible`)을 그대로 쓰고 끝에 회전하는 chevron을 붙인다
- `CodeBlock`, `CodeBlockHeader`, `CodeBlockTitle`, `CodeBlockActions`, `CodeBlockCopyButton`, `CodeBlockContent`, `CodeBlockLine`, `CodeBlockFooter` — 자작 유지 + ui-sdk 관례 이식이다. 코드·로그 블록이며 variant는 default/destructive, size는 default/sm이다. `CodeBlockContent`의 `wrap`은 긴 줄을 접고, `lineNumbers`는 줄 번호를 단다. 칠하기는 하지 않는다. 채팅의 도구 블록은 Streamdown의 하이라이터(`entry/chat/markdown.tsx`의 `codeHighlighter`)로 칠한 토큰을 `CodeBlockLine`에 넣는다. 복사 버튼의 copied 상태는 `Effect`의 `runFork`/`interrupt`로 2초 후 복원한다
- `MessageScrollerProvider`, `MessageScroller`, `MessageScrollerViewport`, `MessageScrollerContent`, `MessageScrollerItem`, `MessageScrollerButton`, `useMessageScroller`, `useMessageScrollerScrollable`, `useMessageScrollerVisibility` — @ui-sdk/react Scroll Area 기반이다. 스크롤 컨테이너는 `ScrollArea`/`ScrollAreaViewport`로 구성하고 stick-to-bottom은 `stickToEnd`와 컨트롤러의 `scrollToEnd`에 위임한다. Provider의 `autoScroll`이면 맨 아래에서 stick-to-bottom이 새 내용을 따라 내려간다. `MessageScrollerContent`의 직계 자식이 하나하나 항목이고, 첫 항목이 뒤로 밀리면 위에 끼운 것으로 보고 보이던 항목의 자리를 지킨다(자작 로직, ScrollArea가 다루지 않는 부분). `MessageScrollerButton`은 맨 끝(또는 처음)에서 멀어지면 나타난다
- `useIsMobile` (`~/hooks/use-mobile`) — 768px 미만인지 `matchMedia`로 따라가는 훅이다. 첫 렌더는 false다
- `AnimatedNumber` — `motion/react` spring으로 숫자를 `ko-KR` 형식으로 부드럽게 바꿔 보여 준다. 스크린리더용 sr-only 값을 따로 렌더한다
- `Attachment`, `AttachmentGroup`, `AttachmentMedia`, `AttachmentContent`, `AttachmentTitle`, `AttachmentDescription`, `AttachmentActions`, `AttachmentAction`, `AttachmentTrigger` — 첨부 파일 카드 묶음이다. `state`는 idle/uploading/processing/error/done이고 size·orientation variant를 둔다
- `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardAction`, `CardContent`, `CardFooter` — 카드 레이아웃이다. size는 default/sm, variant는 default/warning이다
- `Collapsible`, `CollapsibleTrigger`, `CollapsibleContent` — `@ui-sdk/react/collapsible` 래퍼다(2026-12-05 교체). `children`은 `ReactNode`로 좁혔다(ui-sdk 파트가 받는 `ReactNode | ((state) => ReactNode)` 유니언 중 함수형은 trace의 소비 방식과 맞지 않아 제외했다)
- `Combobox`, `ComboboxInput`, `ComboboxContent`, `ComboboxList`, `ComboboxItem`, `ComboboxGroup`, `ComboboxLabel`, `ComboboxEmpty`, `ComboboxSeparator`, `ComboboxChips`, `ComboboxChip`, `ComboboxTrigger`, `ComboboxValue`, `createComboboxController`, `ComboboxController` — @ui-sdk/react Combobox 래퍼다(2026-12-08 기록: Base UI Combobox 시절의 `ComboboxCollection`·`ComboboxChipsInput`·`useComboboxAnchor`는 ui-sdk에 대응 export가 없어 없앴다). `ComboboxInput`은 input-group 안에 열기 버튼(`showTrigger`, 기본 true)과 지우기 버튼(`showClear`)을 둔다. `ComboboxContent`는 `anchor`가 있으면 `data-chips`로 칩 입력 너비를 따른다. `ComboboxItem`은 선택 시 체크 아이콘을 보여 주는 `ComboboxItemIndicator`를 함께 렌더한다. `Combobox`·`ComboboxItem`·`ComboboxChip`은 제네릭(`<T>`)이라 ui-sdk 컴포넌트/타입을 그대로 재노출하거나 ui-sdk가 내보내는 `ComboboxItemProps<T>`/`ComboboxChipProps<T>`로 감싼다
- `Command`, `CommandDialog`, `CommandInput`, `CommandList`, `CommandEmpty`, `CommandGroup`, `CommandItem`, `CommandShortcut`, `CommandSeparator`, `createCommandController`, `CommandController` — @ui-sdk/react Command 래퍼다(2026-12-08 기록: `cmdk` 의존을 없앴다). variant는 default/composer이다. `Command`의 `shouldFilter`는 `filter`로 이름이 바뀌었고 `vimBindings`는 없어졌다(ui-sdk Command에 대응 옵션이 없다). 비제어 상태를 코드에서 다루려면 `createCommandController`로 만든 `controller`를 넘긴다. `CommandItem`의 선택 표시는 `data-selected`/체크 아이콘이 아니라 ui-sdk의 `data-highlighted`로 그리고, ui-sdk `CommandItem`에는 선택 상태 자체가 없어 체크 아이콘은 없앴다(체크가 필요하면 children으로 직접 넣는다)
- `DataList`, `DataListItem` — `dl`/`dt`/`dd` 2열 grid 키-값 목록이다. 이 파일만 `~/lib/utils`의 `cn`을 쓴다
- `Dialog`, `DialogTrigger`, `DialogPortal`, `DialogClose`, `DialogOverlay`, `DialogContent`, `DialogHeader`, `DialogFooter`, `DialogTitle`, `DialogDescription` — `@ui-sdk/react/dialog` 래퍼다(2026-12-05 교체). `showCloseButton` 옵션이 있다. `DialogPortal`은 포털을 만들지 않는 API-호환 통과 컴포넌트다(백드롭·콘텐츠는 ui-sdk가 top layer에 직접 렌더한다). `DialogContent`의 `children`은 `ReactNode`로 좁혔다(collapsible·tooltip과 같은 선례)
- `DropdownMenu` 계열 14개(`DropdownMenuContent`, `DropdownMenuItem`, `DropdownMenuCheckboxItem`, `DropdownMenuRadioGroup`, `DropdownMenuRadioItem`, `DropdownMenuSub`, `DropdownMenuSubTrigger`, `DropdownMenuSubContent`, `DropdownMenuLabel`, `DropdownMenuSeparator`, `DropdownMenuShortcut` 등) — `@ui-sdk/react/menu` 래퍼다(2026-12-04 교체, 이름만 다른 1:1 대응). `DropdownMenuTrigger`/`CheckboxItem`/`SubTrigger`/`RadioItem`의 `children`은 `ReactNode`로 좁혔다. `DropdownMenuCheckboxItem`의 `value`는 선택적이고 없으면 `useId()` fallback을 쓴다. 체크 표시는 `MenuItemIndicator`로 그린다. `DropdownMenuPortal`은 없앴다(ui-sdk Menu는 포털 래퍼가 필요 없다 — 교체 전 15개에서 14개로 공개 API 변경)
- `Empty`, `EmptyHeader`, `EmptyMedia`, `EmptyTitle`, `EmptyDescription`, `EmptyContent` — 빈 상태 화면 블록이다
- `Field`, `FieldSet`, `FieldLegend`, `FieldGroup`, `FieldContent`, `FieldLabel`, `FieldTitle`, `FieldDescription`, `FieldSeparator`, `FieldError` — `@ui-sdk/react/field` 래퍼다(2026-12-05 교체, 1:1 대응 22개 중 하나). 폼 필드 레이아웃과 오류 표시다. orientation은 vertical/horizontal/responsive이다
- `HoverCard`, `HoverCardTrigger`, `HoverCardContent` — `@ui-sdk/react/hover-card` 래퍼다(2026-12-05 교체). `delay`·`closeDelay`는 더 이상 `HoverCardTrigger`가 아니라 `HoverCard` 루트가 받는다(공개 API 변경, context-meter.tsx가 유일한 소비처라 거기서만 옮겼다)
- `Popover`, `PopoverTrigger`, `PopoverContent`, `PopoverHeader`, `PopoverTitle`, `PopoverDescription` — `@ui-sdk/react/popover` 래퍼다(1:1 대응 22개 중 하나로 교체, 공개 API 변경 없음). `PopoverHeader`는 자작 div 레이아웃이다
- `Input`, `Label`, `Separator` — `@ui-sdk/react/input`·`/label`·`/separator` 래퍼다(1:1 대응 22개 중 세 개로 교체, 공개 API 변경 없음). 셋 다 `composeRender`로 호출자 `render`와 래퍼 내부의 `data-slot` 재적용 render를 조합한다(2026-12-05 s1 회귀 수정 — 호출자 render가 조용히 버려지던 문제)
- `Kbd`, `KbdGroup` — 키보드 키 표시다(자작 유지, 이 Goal의 대상이 아니다)
- `InputGroup`, `InputGroupAddon`, `InputGroupButton`, `InputGroupText`, `InputGroupInput`, `InputGroupTextarea` — 입력과 부가 요소 묶음이다. 본문은 예산 때문에 읽지 않았고 export 목록으로만 확인했다
- `PromptInput`, `PromptInputHeader`, `PromptInputTextarea`, `PromptInputFooter`, `PromptInputButton` — input-group 위에 만든 채팅 프롬프트 입력이다. 본문은 읽지 않았다
- `Item`, `ItemMedia`, `ItemContent`, `ItemActions`, `ItemGroup`, `ItemSeparator`, `ItemTitle`, `ItemDescription`, `ItemHeader`, `ItemFooter` — 목록 항목 레이아웃이다. 본문은 읽지 않았다
- `Select` 계열(`Select`, `SelectTrigger`, `SelectContent`, `SelectItem`, `SelectValue`, `SelectGroup`, `SelectLabel`, `SelectSeparator`) — `@ui-sdk/react/select` 래퍼다(2026-12-04 교체). `SelectScrollUpButton`/`SelectScrollDownButton`은 ui-sdk Select에 대응 export가 없어 없앴다(공개 API 변경). `onValueChange`는 `string | null`을 준다(이전 shadcn 타입과 다르다). 체크 표시는 `SelectItemText`+`SelectItemIndicator`로 그린다
- `Sheet` 계열(`SheetTrigger`, `SheetContent`, `SheetHeader`, `SheetFooter`, `SheetTitle`, `SheetDescription`, `SheetClose`, `SheetOverlay`, `SheetPortal`) — `@ui-sdk/react/drawer` 기반 사이드 시트다(2026-12-05 교체, 이름만 다른 1:1 대응). `SheetContent`의 `side`(기본 right)는 context로 Drawer 루트에 전달한다. `SheetPortal`은 자체로는 아무 것도 더하지 않고 children만 렌더하는 API-호환 통과 컴포넌트다. `SheetContent`의 `children`은 dialog와 같은 선례로 `ReactNode`로 좁혔다
- `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent`, `tabsListVariants` — `@ui-sdk/react/tabs` 래퍼다(2026-12-05 교체). 선택된 탭은 ui-sdk가 쓰는 `data-selected`(Base UI 시절 `data-active`가 아니다)로 표시되고, `data-orientation`만 내려오므로 가로/세로 클래스는 `group-data-[orientation=horizontal]/tabs:`·`group-data-[orientation=vertical]/tabs:` 선택자를 쓴다
- `Tooltip`, `TooltipTrigger`, `TooltipContent`, `TooltipProvider` — `@ui-sdk/react/tooltip` 래퍼다(2026-12-05 교체). `TooltipProvider`는 자체로는 아무 것도 더하지 않고 children만 렌더하는 통과 컴포넌트가 됐다(ui-sdk는 provider 없이 툴팁을 묶는다). 이전 Provider의 `delay=0` 기본값은 `Tooltip` 루트가 이어받는다(ui-sdk 자체 기본은 600ms). `TooltipContent`는 닫혀도 DOM에 남고 `hidden` 속성으로 숨는다(이전은 Portal로 언마운트)
- `Marker`, `MarkerIcon`, `MarkerContent`, `markerVariants`, `Spinner` — 기타 프리미티브다(레이아웃·장식, 이 Goal의 대상이 아니다). 본문은 읽지 않았다
- `ScrollArea`, `ScrollBar` — `@ui-sdk/react/scroll-area` 래퍼다(1:1 대응 22개 중 하나로 교체, 공개 API 변경 없음)
- `Switch` — `@ui-sdk/react/switch` 래퍼다(1:1 대응 22개 중 하나로 교체, 공개 API 변경 없음). size는 default/sm이다
- `Textarea` — `@ui-sdk/react/textarea` 래퍼다(1:1 대응 22개 중 하나로 교체, 공개 API 변경 없음). `Input`·`Label`·`Separator`와 같은 `composeRender` 조합을 쓴다
- 하위 디렉터리 없음

## Invariants

- 모든 컴포넌트는 `data-slot` 값을 붙이고, 다른 컴포넌트가 이 값을 CSS 선택자로 참조한다. 예: `has-data-[slot=alert-action]:pr-18`, `has-data-[slot=card-action]:grid-cols-[1fr_auto]`, `CommandShortcut`의 `group-data-highlighted/command-item:text-foreground`, `Kbd`의 `in-data-[slot=tooltip-content]`, `CommandItem`의 `in-data-[slot=dialog-content]`, `AttachmentGroup`의 `*:data-[slot=attachment]`. slot 이름을 바꾸면 이 스타일이 조용히 깨진다
- `Attachment`의 `state`는 `"idle" | "uploading" | "processing" | "error" | "done"` 유니온이고 기본값은 `done`이다. 이 값은 `data-state`로 내려가고, 하위 슬롯이 `group-data-[state=...]/attachment`로 shimmer, opacity, 오류 색을 결정한다
- `AttachmentTrigger`는 `render`가 없으면 `type`을 기본 `"button"`으로 둔다. 그래서 form submit이 일어나지 않는다. `render`를 넘기면 전달된 `type`만 쓴다
- `AnimatedNumber`의 애니메이션 span은 `aria-hidden`이다. 스크린리더는 `sr-only` 최종값만 읽는다. `useReducedMotion()`이 true면 `spring.jump`으로 즉시 표시하고, 아니면 `spring.set`으로 이징한다
- `FieldError`는 `children`을 `errors`보다 먼저 쓴다. `errors`는 `message` 기준으로 중복을 제거하고, 1개면 텍스트, 여러 개면 `ul`로 보여 준다. 내용이 없으면 `null`을 렌더하며, truthy 판정은 `../../truthy.ts`의 `isTruthy`로 한다
- `DialogContent`의 `showCloseButton` 기본값은 true다. `DialogFooter`와 `CommandDialog`는 기본 false다. `CommandDialog`는 접근성을 위해 `DialogTitle`/`DialogDescription`을 `sr-only` 헤더로 항상 렌더한다
- `DialogPortal`·`SheetPortal`·`AlertDialogPortal`·`TooltipProvider`는 모두 같은 모양의 API-호환 통과 컴포넌트다: ui-sdk가 top layer나 provider 없는 구조로 직접 처리해, 넷 모두 자체로는 아무 것도 더하지 않고 children만(`<>{children}</>`) 렌더한다. 호출부를 고치지 않으려고 남긴 빈 래퍼이지 실제 포털이나 provider가 아니다
- ui-sdk 파트에 `render={<div data-slot="..." />}`처럼 요소를 넘기면 그 요소의 props가 파트가 자동 주입하는 props(기본 `data-slot` 포함)보다 이긴다(jsdom 실측, dialog/alert-dialog/sheet/popover/collapsible 전반에 쓰는 관례). 커스텀 `data-slot` 이름이 필요한 래퍼는 이 방식으로 고정한다
- `FieldLabel`은 호출자가 `htmlFor`를 직접 주면 ui-sdk `FieldLabelPrimitive`의 자동 배선(필드와 라벨 id를 서로 잇는 것)을 건너뛰고 평문 `Label`을 쓴다. `htmlFor`가 없을 때만 `FieldLabelPrimitive`의 `render` 콜백으로 `Label`을 감싸 자동 배선을 받는다
- `DropdownMenuSubContent`는 `DropdownMenuContent`를 재사용하고, 기본값으로 side=right, alignOffset=-3, sideOffset=0을 쓴다. 둘 다 같은 ui-sdk `MenuContent` 파트 하나로 렌더되며(Portal·Positioner 구조는 없다), className만 다시 준다
- 컴포넌트 사이 의존 방향은 다음과 같다. `command`는 `dialog`, `input-group`에 의존한다. `combobox`는 `input-group`에 의존한다. `attachment`/`dialog`/`sheet`/`input-group`는 `button`에 의존한다. `field`는 `label`, `separator`에 의존한다. `prompt-input`은 `input-group`에, `input-group`은 `input`, `textarea`에, `item`은 `separator`에 의존한다. `trace`는 `collapsible`에, `code-block`과 `message-scroller`는 `button`에 의존한다. 모두 `~/components/ui/*` alias로 가져온다
- `sidebar`는 `button`, `input`, `separator`, `sheet`, `skeleton`, `tooltip`, `~/hooks/use-mobile`에 의존하고, `alert-dialog`는 `button`에 의존한다. 두 파일과 `skeleton`, `use-mobile`은 `shadcn add sidebar alert-dialog`로 받았다. 이미 있던 `button`·`input`·`separator`·`tooltip`·`sheet`는 CLI가 덮어쓴 것을 되돌렸다
- `progress`, `toggle`, `toggle-group`, `button-group`은 `shadcn add progress toggle-group button-group`으로 받았다. CLI가 덮어쓴 `separator`는 되돌렸다. `toggle-group.tsx`는 `--gap`을 `CSSProperties`에 길이(`calc(var(--spacing) * N)`)로 선언해 `as` 단언을 없앴고, `gap-(--gap)`이 그 값을 읽는다
- `sidebar.tsx`는 아래 임의 값 치환 말고는 CLI 원본과 다음만 다르다. 저장소 lint를 통과하려고 `--sidebar-width`·`--sidebar-width-icon`·`--skeleton-width`를 `CSSProperties`에 선언해 `as` 단언을 없앴다. `setOpen`은 boolean만 받는다. `SidebarMenuButton`의 `tooltip`은 `ReactNode`다. `SidebarSeparator`는 `data-horizontal:w-auto`를 쓴다. 원본의 `w-auto`는 `Separator`의 `data-horizontal:w-full`에 져서 사이드바 밖으로 8px 넘쳤다
- `message`, `bubble`, `trace`는 ui-sdk 관례 이식 자작 구현이다. `message`는 data-slot을 달린 div 파트만 있고, `bubble`은 `BubbleContent`를 `@ui-sdk/react/primitive`의 `renderElement`로 그린다. `trace`는 접기 동작에 1:1 대응 `Collapsible`(`~/components/ui/collapsible`)을 그대로 쓴다. 세 파일 모두 `data-slot` 관례를 유지한다
- `code-block`은 자작 유지 + Effect 기반 구현이다. copied 상태는 `Effect.runFork`/`Fiber.interrupt`로 2초 후 복원하며, CLI(`shadcn add code-block`)가 함께 준 `~/hooks/use-highlighted-code`·`~/lib/highlighter`와 의존성 `shiki`는 이미 지워져 있다. `CodeBlockCopyButton`의 Button은 1:1 대응 22개라 유지한다. `code-block.tsx`는 저장소 lint를 통과하려고 `typeof` 대신 `Predicate.isString`을 쓰고, 줄 번호 시작값을 inline `counterReset` 대신 `CSSProperties`에 선언한 `--code-block-line-start`로 넘긴다
- `message-scroller`는 @ui-sdk/react Scroll Area 기반이다. 스크롤 컨테이너는 `ScrollArea`/`ScrollAreaViewport`로 구성하고 stick-to-bottom은 `stickToEnd`와 컨트롤러의 `scrollToEnd`에 위임한다(prepend 앵커링·항목 요구사항·data-slot 관례는 자작 로직으로 유지). `MessageScrollerViewport`의 `data-slot="message-scroller-viewport"`와 `MessageScrollerButton`의 render/variant/size/behavior prop과 훅 3종 시그니처는 바뀌지 않았다(2026-12-02 기록). 앱 코드는 `MessageScrollerContent`에 여백·간격을 줄 수 있다(루트 `vite.config.ts`의 `no-restyle` contract)
- 이 폴더는 shadcn의 `no-restyle`만 받지 않는다(루트 `vite.config.ts`의 override). 컴포넌트끼리 클래스로 조합하므로 @shadcn/lint 문서가 컴포넌트 폴더에 권하는 설정이다. anti-slop 규칙, 나머지 shadcn 규칙, Effect 언어 서비스 진단은 그대로 받는다. CLI로 받은 파일이 규칙에 걸리면 그 파일을 고치고 CLI 원본과 다른 점을 여기에 적는다
- CLI 원본의 임의 값은 테마 값으로 바꿨다(`no-arbitrary-values`). 새로 받은 파일도 같은 표로 바꾼다
  - 같은 값: `text-[0.625rem]` → `text-3xs`, `ring-[3px]` → `ring-3`, `p-[3px]` → `p-0.75`, `py-[calc(--spacing(1.25))]` → `py-1.25`, `rounded-[2px]` → `rounded-xs`, `rounded-[inherit]` → `rounded-inherit`(`app.css`의 utility)
  - 가장 가까운 반경 단계: `rounded-[calc(var(--radius-sm)-2px)]` → `rounded-xs`(2.32px → 2px), `rounded-[calc(var(--radius-sm)+2px)]` → `rounded-md`(6.32px → 5.76px). `rounded-[min(var(--radius-md),8px)]`는 지금 반경에서 `rounded-md`와 같아, 이미 `rounded-md`인 base에 맡기고 지웠다
  - `transition-[…]`: 크기·위치를 움직이는 것은 `transition-all`, 색·그림자·이동·투명도는 `transition`
  - 색은 `app.css`의 토큰이다. `color-mix(…, var(--foreground) 5%)` hover는 `secondary-hover`·`muted-hover`, `tinted` Bubble의 `oklch(from var(--primary) …)`는 `primary-tint`·`primary-tint-hover`다. 다크 값은 `.dark`의 `--primary-tint`가 맡아 `dark:` 클래스를 지웠다
  - `shadow-[0_0_0_1px_…]` → `shadow-sidebar-outline`·`shadow-sidebar-outline-hover`, `ease-[cubic-bezier(…)]` → `ease-in-expo`·`ease-out-quint`
  - `InputGroupButton`은 cva 대신 `data-size` 선택자로 크기를 고른다. 클래스 목록이 정적이어야 `require-static-classes`가 검사할 수 있다
- 클래스 병합은 `cn` 모듈 alias로 하고 variant는 `cva`로 정의한다. 예외로 `data-list.tsx`는 `~/lib/utils`의 `cn`을 쓴다. `field.tsx`, `label.tsx`, `separator.tsx`, `combobox.tsx`, `toggle.tsx`, `toggle-group.tsx`는 파일 맨 위에 `"use client"`를 선언한다

## Side Effects

- `DialogContent`, `DropdownMenuContent`, `HoverCardContent`, `ComboboxContent`는 제자리에서 top layer(popover)로 뜬다. @ui-sdk/react에 Portal 컴포넌트는 없고, top layer를 지원하지 않는 브라우저에서만 ui-sdk가 내부적으로 문서 body 쪽으로 옮긴다(Dialog는 React 포털을 쓰지 않는다)
- `AnimatedNumber`는 `useEffect`에서 `motion/react` spring 값을 바꿔 브라우저 애니메이션 프레임을 돌린다
- `CodeBlockCopyButton`은 `Effect` runFork로 2초 뒤 복원되는 복사 타이머를 돌린다(`Fiber.interrupt`로 취소)
- `MessageScroller`는 `ResizeObserver`와 `requestAnimationFrame`으로 스크롤 위치·항목 가시성을 관찰한다
- 이 밖에 SQLite, 파일 시스템, 네트워크, 환경 변수 접근은 읽은 파일에 없다

## Verification

- Run: `vp run agent#typecheck` (저장소 루트)
- Run: `vp test` (`apps/agent`에서)
- Run: `vp run test:browser` (저장소 루트, 브라우저 테스트)
