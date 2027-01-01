"use client";

import { MessageSquareIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { addFindingCommentAction } from "@/app/(app)/findings/actions";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { COMMENT_MAX_LENGTH } from "@/domain/models/comment";
import { useWorkspace } from "@/hooks/use-workspace";
import type { CommentView } from "@/lib/dashboard/views";
import { formatRelative } from "@/lib/format";

/** Discussion on a finding. Every member, including viewers, can comment. */
export function FindingComments({ findingId, comments }: { findingId: string; comments: CommentView[] }) {
  const { organization } = useWorkspace();
  const [body, setBody] = useState("");
  const [pending, startTransition] = useTransition();
  const now = new Date();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const text = body.trim();
    if (!text) return;
    startTransition(async () => {
      const result = await addFindingCommentAction({ orgId: organization.id, findingId, body: text });
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      setBody("");
      toast.success("Comment added");
    });
  }

  return (
    <div className="space-y-4">
      {comments.length === 0 ? (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <MessageSquareIcon className="size-4" aria-hidden /> No comments yet.
        </p>
      ) : (
        <ul className="space-y-3">
          {comments.map((c) => (
            <li key={c.id} className="rounded-lg border px-3 py-2">
              <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                <span className="font-medium">{c.authorName ?? "Member"}</span>
                <time className="text-muted-foreground" dateTime={c.createdAt}>
                  {formatRelative(c.createdAt, now)}
                </time>
              </div>
              <p className="mt-1 text-sm whitespace-pre-line">{c.body}</p>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit} className="space-y-2">
        <Label htmlFor="new-comment">Add a comment</Label>
        <Textarea id="new-comment" value={body} onChange={(e) => setBody(e.target.value)} maxLength={COMMENT_MAX_LENGTH} placeholder="Share context with your team…" />
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={pending || !body.trim()}>
            {pending && <Spinner />}
            Comment
          </Button>
        </div>
      </form>
    </div>
  );
}
