/**
 * Watch a live feed of NIP-22 comments and the notes, videos and links people are commenting on
 * @tags nip-22, comment, feed, replies, cast, live
 * @related threading/thread-loading, feed/relay-timeline
 */
import { Comment } from "applesauce-common/casts";
import { COMMENT_KIND, CommentPointer, getMediaAttachments } from "applesauce-common/helpers";
import { castTimelineStream } from "applesauce-common/observable";
import { castEvent, castUser, EventStore, User } from "applesauce-core";
import {
  getDisplayName,
  getProfilePicture,
  getPubkeyFromDecodeResult,
  getTagValue,
  isImageURL,
  kinds,
  NostrEvent,
} from "applesauce-core/helpers";
import { createEventLoaderForStore } from "applesauce-loaders/loaders";
import { type ComponentMap, use$, useRenderedContent } from "applesauce-react/hooks";
import { RelayPool } from "applesauce-relay";
import { ExternalLink, MessageCircle } from "lucide-react";
import { useMemo, useState } from "react";
import { map, of, switchMap } from "rxjs";

import RelayPicker from "../../components/relay-picker";
import { relayTimeline } from "../../extra/relay-timeline";
import { verifyEvent } from "../../extra/verifier";
import { lookupRelays$ } from "../../settings";

const DEFAULT_RELAY = "wss://relay.ditto.pub/";
const FALLBACK_RELAYS = ["wss://relay.ditto.pub/", "wss://relay.primal.net/", "wss://relay.damus.io/"];

/** Friendly names for the kinds people usually comment on */
const KIND_LABELS: Record<number, string> = {
  [kinds.Metadata]: "Profile",
  [kinds.ShortTextNote]: "Note",
  [kinds.LongFormArticle]: "Article",
  [COMMENT_KIND]: "Comment",
  20: "Picture",
  21: "Video",
  22: "Short video",
  34235: "Video",
  34236: "Short video",
};

const eventStore = new EventStore({ verifyEvent });
const pool = new RelayPool();

// Loads the profiles, roots and parent comments that the casts ask for
createEventLoaderForStore(eventStore, pool, { lookupRelays: lookupRelays$, extraRelays: FALLBACK_RELAYS });

/** Streams the comments from a relay, cast to Comment, along with the relay's status */
function comments$(relay: string) {
  return relayTimeline(eventStore, pool, [relay], { kinds: [COMMENT_KIND], limit: 200 }).pipe(
    switchMap(({ events, status, errors }) =>
      of(events).pipe(
        castTimelineStream(Comment, eventStore),
        map((comments) => ({ comments, status, errors })),
      ),
    ),
  );
}

/** Returns a stable key for the thing a comment thread is attached to */
function getRootKey(pointer: CommentPointer) {
  if (pointer.type === "event") return pointer.id;
  if (pointer.type === "address") return `${pointer.kind}:${pointer.pubkey}:${pointer.identifier}`;
  return pointer.identifier;
}

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const TIME_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
];

function timeAgo(date: Date) {
  const seconds = (date.getTime() - Date.now()) / 1000;

  for (const [unit, size] of TIME_UNITS) {
    if (Math.abs(seconds) >= size) return relativeTime.format(Math.round(seconds / size), unit);
  }

  return "just now";
}

function Avatar({ user, size = "size-10" }: { user: User; size?: string }) {
  const profile = use$(user.profile$);
  const picture = getProfilePicture(profile, `https://robohash.org/${user.pubkey}.png`);

  return <img src={picture} alt="" className={`${size} shrink-0 rounded-full bg-base-300 object-cover`} />;
}

function Name({ user, className = "font-semibold" }: { user: User; className?: string }) {
  const profile = use$(user.profile$);
  return <span className={`truncate ${className}`}>{getDisplayName(profile, user.npub.slice(0, 12))}</span>;
}

/** Renders a nostr: mention as the user's name instead of a long nprofile */
function Mention({ encoded, pubkey }: { encoded: string; pubkey?: string }) {
  if (!pubkey) return <span className="text-primary">{encoded.slice(0, 16)}…</span>;

  return (
    <span className="text-primary">
      @<Name user={castUser(pubkey, eventStore)} className="" />
    </span>
  );
}

const contentCache = Symbol("comment-feed-content");

// Previews render inside buttons, so they avoid links and full size images
const previewComponents: ComponentMap = {
  text: ({ node }) => <span>{node.value}</span>,
  link: ({ node }) => <span className="text-primary break-all">{node.value}</span>,
  mention: ({ node }) => <Mention encoded={node.encoded} pubkey={getPubkeyFromDecodeResult(node.decoded)} />,
  hashtag: ({ node }) => <span className="text-primary">#{node.name}</span>,
  emoji: ({ node }) => <img src={node.url} alt={node.raw} className="inline-block size-5" />,
  gallery: ({ node }) => <span className="text-primary">[{node.links.length} media]</span>,
};

function InlineImage({ url }: { url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer" className="inline-block">
      <img src={url} alt="" className="max-h-72 rounded-box border border-base-300 object-cover" />
    </a>
  );
}

const components: ComponentMap = {
  ...previewComponents,
  link: ({ node }) =>
    isImageURL(node.href) ? (
      <InlineImage url={node.href} />
    ) : (
      <a className="link link-primary break-all" href={node.href} target="_blank" rel="noreferrer">
        {node.value}
      </a>
    ),
  gallery: ({ node }) => (
    <span className="my-2 flex flex-wrap gap-2">
      {node.links.map((url) => (
        <InlineImage key={url} url={url} />
      ))}
    </span>
  ),
};

function Content({ event, className = "" }: { event: NostrEvent; className?: string }) {
  const content = useRenderedContent(event, components, { cacheKey: contentCache });
  return <div className={`whitespace-pre-wrap break-words ${className}`}>{content}</div>;
}

function Preview({ event, maxLength, className = "" }: { event: NostrEvent; maxLength: number; className?: string }) {
  const content = useRenderedContent(event, previewComponents, { cacheKey: contentCache, maxLength });
  return <div className={`whitespace-pre-wrap break-words text-base-content/70 ${className}`}>{content}</div>;
}

/** Shows a note, video or article that is the root of a comment thread */
function RootEventPreview({ root, compact }: { root: NostrEvent; compact?: boolean }) {
  const author = castUser(root, eventStore);
  const media = getMediaAttachments(root)[0];
  const thumbnail = media?.image ?? media?.thumbnail ?? (media?.type?.startsWith("image/") ? media.url : undefined);
  const title = getTagValue(root, "title");

  return (
    <div className="flex min-w-0 gap-3">
      {thumbnail && (
        <img src={thumbnail} alt="" className={`${compact ? "size-12" : "size-20"} shrink-0 rounded object-cover`} />
      )}

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm">
          <Avatar user={author} size="size-5" />
          <Name user={author} className="font-medium" />
          <span className="badge badge-ghost shrink-0">{KIND_LABELS[root.kind] ?? `Kind ${root.kind}`}</span>
        </div>

        {title && <div className="mt-1 truncate font-semibold">{title}</div>}
        {!title && root.kind !== kinds.Metadata && (
          <Preview
            event={root}
            maxLength={compact ? 120 : 280}
            className={`mt-1 text-sm ${compact ? "line-clamp-2" : "line-clamp-3"}`}
          />
        )}
      </div>
    </div>
  );
}

/** Shows what a comment thread is attached to: a Nostr event or something external like a URL */
function RootPreview({ comment, compact }: { comment: Comment; compact?: boolean }) {
  const root = use$(comment.root$);
  const pointer = comment.rootPointer;

  if (pointer.type === "external") {
    return (
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <ExternalLink className="size-4 shrink-0" />
        <span className="truncate">{pointer.identifier}</span>
      </div>
    );
  }

  if (!root) {
    return (
      <div className="flex flex-col gap-2">
        <div className="skeleton h-4 w-32" />
        <div className="skeleton h-4 w-full" />
      </div>
    );
  }

  return <RootEventPreview root={root} compact={compact} />;
}

/** Describes what a comment is responding to, like "replied to a comment" or "commented on a note" */
function getActionLabel(comment: Comment) {
  if (comment.replyPointer?.kind === COMMENT_KIND) return "replied to a comment";

  const pointer = comment.rootPointer;
  if (pointer.type === "external") {
    return pointer.identifier.startsWith("http") ? "commented on a website" : "commented on an external item";
  }

  const label = (KIND_LABELS[pointer.kind] ?? "post").toLowerCase();
  return `commented on ${/^[aeiou]/.test(label) ? "an" : "a"} ${label}`;
}

/** Shows the comment that a reply is answering */
function ParentQuote({ comment }: { comment: Comment }) {
  const parent = use$(comment.parent$);
  if (!parent || parent.kind !== COMMENT_KIND) return null;

  const parentComment = castEvent(parent, Comment, eventStore);

  return (
    <div className="flex gap-3">
      <Avatar user={parentComment.author} size="size-8" />
      <div className="min-w-0">
        <Name user={parentComment.author} className="font-medium" />
        <Preview event={parent} maxLength={160} className="line-clamp-2" />
      </div>
    </div>
  );
}

/** Reads top to bottom: the post being discussed, the comment being answered, then the new comment */
function CommentRow({ comment, onSelectRoot }: { comment: Comment; onSelectRoot?: (key: string) => void }) {
  const isReplyToComment = comment.replyPointer?.kind === COMMENT_KIND;

  return (
    <article className="flex flex-col gap-3 border-b border-base-300 px-6 py-5">
      {onSelectRoot && (
        <button
          className="rounded-box border border-base-300 bg-base-200 p-3 text-left hover:border-primary"
          onClick={() => onSelectRoot(getRootKey(comment.rootPointer))}
          title="Show every comment on this"
        >
          <RootPreview comment={comment} />
        </button>
      )}

      <div className="ms-4 flex flex-col gap-3 border-s-2 border-base-300 ps-4">
        {isReplyToComment && <ParentQuote comment={comment} />}

        <div className="flex gap-3">
          <Avatar user={comment.author} />

          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <header className="flex flex-wrap items-baseline gap-x-2">
              <Name user={comment.author} />
              <span className="text-base-content/60">{getActionLabel(comment)}</span>
              <span className="text-sm text-base-content/60">{timeAgo(comment.createdAt)}</span>
            </header>

            <Content event={comment.event} className="text-lg" />
          </div>
        </div>
      </div>
    </article>
  );
}

/** A thread root in the sidebar with the people commenting on it */
function HotThread({ comments, selected, onSelect }: { comments: Comment[]; selected: boolean; onSelect: () => void }) {
  const commenters = [...new Map(comments.map((comment) => [comment.author.pubkey, comment.author])).values()];

  return (
    <button
      className={`flex w-full flex-col gap-2 border-b border-base-300 p-4 text-left hover:bg-base-200 ${selected ? "bg-base-200" : ""}`}
      onClick={onSelect}
    >
      <RootPreview comment={comments[0]} compact />

      <div className="flex items-center gap-2">
        <div className="flex -space-x-2">
          {commenters.slice(0, 5).map((user) => (
            <Avatar key={user.pubkey} user={user} size="size-6 ring-2 ring-base-100" />
          ))}
        </div>
        <span className="badge badge-primary ms-auto gap-1">
          <MessageCircle className="size-4" />
          {comments.length}
        </span>
      </div>
    </button>
  );
}

export default function CommentFeed() {
  const [relay, setRelay] = useState(DEFAULT_RELAY);
  const [selectedRoot, setSelectedRoot] = useState<string | null>(null);

  const feed = use$(() => comments$(relay), [relay]);
  const comments = feed?.comments ?? [];

  // Group comments by the thing they are attached to, busiest first
  const threads = useMemo(() => {
    const byRoot = new Map<string, Comment[]>();
    for (const comment of comments) {
      const key = getRootKey(comment.rootPointer);
      byRoot.set(key, [...(byRoot.get(key) ?? []), comment]);
    }

    return [...byRoot.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [comments]);

  const thread = selectedRoot ? threads.find(([key]) => key === selectedRoot)?.[1] : undefined;
  const visible = thread ?? comments;

  const changeRelay = (url: string) => {
    setRelay(url);
    setSelectedRoot(null);
  };

  return (
    <div className="flex min-h-0 grow">
      <aside className="flex w-72 shrink-0 flex-col border-e border-base-300">
        <div className="flex flex-col gap-3 border-b border-base-300 p-4">
          <RelayPicker value={relay} onChange={changeRelay} />

          <div className="flex flex-wrap items-center gap-2">
            {feed?.status === "live" && (
              <span className="badge badge-success gap-2">
                <span className="status status-success animate-pulse" /> Live
              </span>
            )}
            {feed?.status === "loading" && <span className="loading loading-dots" />}
            <span className="badge badge-ghost">{comments.length} comments</span>
            <span className="badge badge-ghost">{threads.length} threads</span>
          </div>

          {feed?.errors.map((error) => (
            <p key={error} role="alert" className="text-sm text-error">
              {error}
            </p>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {threads.slice(0, 50).map(([key, threadComments]) => (
            <HotThread
              key={key}
              comments={threadComments}
              selected={key === selectedRoot}
              onSelect={() => setSelectedRoot(key === selectedRoot ? null : key)}
            />
          ))}
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto">
        {thread && (
          <div className="flex items-start gap-4 border-b border-base-300 bg-base-200 px-6 py-4">
            <div className="min-w-0 flex-1">
              <RootPreview comment={thread[0]} />
            </div>
            <span className="badge badge-primary gap-1">
              <MessageCircle className="size-4" />
              {thread.length}
            </span>
            <button className="btn btn-sm btn-ghost" onClick={() => setSelectedRoot(null)}>
              Show all
            </button>
          </div>
        )}

        {visible.map((comment) => (
          <CommentRow key={comment.id} comment={comment} onSelectRoot={thread ? undefined : setSelectedRoot} />
        ))}

        {comments.length === 0 && (
          <div className="flex justify-center p-12 text-base-content/60">
            {feed?.status === "loading" ? <span className="loading loading-spinner loading-lg" /> : "No comments yet"}
          </div>
        )}
      </main>
    </div>
  );
}
