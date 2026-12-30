import { Array as Arr, Cause, Effect, Option } from "effect";
import type { Snapshot } from "../files/listing.ts";
import {
  decodeSearchCursor,
  encodeSearchCursor,
  type SearchCursor,
  type SearchPage,
  type SearchPosition,
} from "../files/search.ts";
import { isTruthy } from "../truthy.ts";

const listPageSize = 500;

/** Characters of paths one list page holds, so long paths cannot crowd the model's context. */
export const listPageCharacters = 16_000;

/** What the model passed to continue a page. An empty string means the first page. */
export const givenPage = (token: string | undefined) => Option.liftPredicate(token, isTruthy);

/** The listing an earlier page took, failing with how to `restart` once it is gone. */
export const requireSnapshot = (restart: string) =>
  Effect.flatMap((found: Snapshot | undefined) =>
    Effect.fromOption(
      Option.fromUndefinedOr(found),
      () => new Cause.UnknownError(new Error(`snapshot_expired: ${restart}`)),
    ),
  );

/**
 * One list page of a listing from `offset`: at most {@link listPageSize} paths and, counting each
 * with its JSON quotes and comma, {@link listPageCharacters}, but always one while any are left.
 */
export const listedPage = ({
  view,
  offset,
}: {
  readonly view: Snapshot;
  readonly offset: number | undefined;
}) => {
  const start = Math.max(0, offset ?? 0);
  const window = view.paths.slice(start, start + listPageSize);
  const fitting = Arr.takeWhile(
    Arr.scan(window, 0, (length, path) => length + path.length + 3).slice(1),
    (length) => length <= listPageCharacters,
  ).length;
  const paths = window.slice(0, Math.max(1, fitting));
  const next = start + paths.length;
  return {
    total: view.paths.length,
    excludedCredentialFiles: view.excluded,
    truncated: view.truncated,
    paths,
    nextOffset: next < view.paths.length ? next : null,
  };
};

interface FileSearch {
  readonly query: string;
  readonly caseSensitive: boolean;
}

const invalidCursor = () =>
  new Cause.UnknownError(
    new Error("invalid_cursor: pass nextCursor unchanged, with the same query and caseSensitive."),
  );

/** Where the search goes on, or none for its first page. A cursor continues only its own search. */
export const searchPosition = ({
  cursor,
  query,
  caseSensitive,
}: FileSearch & { readonly cursor: string | undefined }): Effect.Effect<
  Option.Option<SearchCursor>,
  Cause.UnknownError
> =>
  Option.match(givenPage(cursor), {
    onNone: () => Effect.succeedNone,
    onSome: (given) =>
      Effect.succeed(Option.fromUndefinedOr(decodeSearchCursor(given))).pipe(
        Effect.filterOrFail(
          Option.exists((at) => at.query === query && at.caseSensitive === caseSensitive),
          invalidCursor,
        ),
      ),
  });

/**
 * The place in `view` a page starts from. A place past the listing is refused: the page would find
 * nothing there and count as complete.
 */
export const searchStart = ({
  view,
  position,
}: {
  readonly view: Snapshot;
  readonly position: Option.Option<SearchPosition>;
}): Effect.Effect<SearchPosition, Cause.UnknownError> =>
  Option.match(position, {
    onNone: () => Effect.succeed({ file: 0, line: 0 }),
    onSome: ({ file, line }) =>
      file < view.paths.length ? Effect.succeed({ file, line }) : Effect.fail(invalidCursor()),
  });

/** What a search page tells the model. A listing that was cut short never counts as complete. */
export const searchedPage = ({
  view,
  page,
  query,
  caseSensitive,
}: FileSearch & { readonly view: Snapshot; readonly page: SearchPage }) => ({
  filesInView: view.paths.length,
  truncated: view.truncated,
  matches: page.matches,
  skipped: page.skipped,
  nextCursor:
    page.next === null
      ? null
      : encodeSearchCursor({ snapshot: view.id, query, caseSensitive, ...page.next }),
  complete: page.next === null && page.skipped.length === 0 && !view.truncated,
});
