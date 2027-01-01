import { stageAuditLog, type Repositories } from "@/domain/data/repositories";
import { serverTimestamp, type DataStore, type ReadOps } from "@/domain/data/store";
import {
  addCommentInputSchema,
  commentBodySchema,
  type Comment,
  type CommentTargetType,
} from "@/domain/models";
import { ServiceError } from "@/domain/organizations/errors";
import { hasPermission } from "@/domain/rbac/roles";
import { authorize, notFound, parseInput, type Actor } from "@/domain/services/access";

/** Discussion threads on findings, flags, pull requests and scans. */
export class CommentService {
  constructor(
    private readonly store: DataStore,
    private readonly repos: Repositories,
  ) {}

  private targetExists(organizationId: string, type: CommentTargetType, id: string, reader: ReadOps) {
    const repo = {
      finding: this.repos.findings,
      flag: this.repos.flags,
      pullRequest: this.repos.pullRequests,
      scan: this.repos.scans,
    }[type];
    return repo.get(organizationId, id, reader);
  }

  async add(actor: Actor, organizationId: string, input: unknown): Promise<{ commentId: string }> {
    const data = parseInput(addCommentInputSchema, input);
    const commentId = this.repos.comments.newId(organizationId);
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "org.read", tx);
      if (!(await this.targetExists(organizationId, data.targetType, data.targetId, tx))) {
        notFound("Comment target");
      }
      const doc: Record<keyof Comment, unknown> = {
        organizationId,
        targetType: data.targetType,
        targetId: data.targetId,
        authorUid: actor.uid,
        authorName: actor.displayName,
        body: data.body,
        editedAt: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      tx.create(this.repos.comments.ref(organizationId, commentId), doc as never);
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "comment.added",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: data.targetType, id: data.targetId },
        metadata: { commentId, length: data.body.length },
      });
    });
    return { commentId };
  }

  async edit(actor: Actor, organizationId: string, commentId: string, body: unknown): Promise<void> {
    const text = parseInput(commentBodySchema, body);
    await this.store.runTransaction(async (tx) => {
      await authorize(this.repos.members, organizationId, actor, "org.read", tx);
      const comment = (await this.repos.comments.get(organizationId, commentId, tx)) ?? notFound("Comment");
      if (comment.data.authorUid !== actor.uid) {
        throw new ServiceError("permission-denied", "You can only edit your own comments.");
      }
      tx.update(this.repos.comments.ref(organizationId, commentId), {
        body: text,
        editedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "comment.updated",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "comment", id: commentId },
        metadata: { targetType: comment.data.targetType, targetId: comment.data.targetId, length: text.length },
      });
    });
  }

  /** Authors delete their own comments; admins can moderate any comment. */
  async remove(actor: Actor, organizationId: string, commentId: string): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      const membership = await authorize(this.repos.members, organizationId, actor, "org.read", tx);
      const comment = (await this.repos.comments.get(organizationId, commentId, tx)) ?? notFound("Comment");
      if (comment.data.authorUid !== actor.uid && !hasPermission(membership.data.role, "members.manage")) {
        throw new ServiceError("permission-denied", "You can only delete your own comments.");
      }
      tx.delete(this.repos.comments.ref(organizationId, commentId));
      stageAuditLog(this.store, tx, {
        organizationId,
        action: "comment.deleted",
        actorUid: actor.uid,
        actorEmail: actor.email,
        target: { type: "comment", id: commentId },
        metadata: { targetType: comment.data.targetType, targetId: comment.data.targetId, byAuthor: comment.data.authorUid === actor.uid },
      });
    });
  }
}
