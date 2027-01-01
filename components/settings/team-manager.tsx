"use client";

import { MailIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useTransition } from "react";
import { toast } from "sonner";
import {
  changeRoleAction,
  removeMemberAction,
  revokeInvitationAction,
} from "@/app/(app)/settings/team/actions";
import { InviteMemberDialog } from "@/components/settings/invite-member-dialog";
import { EmptyState } from "@/components/shared/empty-state";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ROLES, ROLE_LABELS, isRole, type Role } from "@/domain/rbac/roles";
import { useCan, useWorkspace } from "@/hooks/use-workspace";

export interface TeamMember {
  uid: string;
  email: string | null;
  displayName: string | null;
  role: Role;
  joinedAt: string;
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: Role;
  expiresAt: string;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function ConfirmButton({
  label,
  title,
  description,
  confirmLabel,
  onConfirm,
  disabled,
}: {
  label: string;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label} disabled={disabled}>
          <Trash2Icon />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{confirmLabel}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function TeamManager({
  members,
  invitations,
}: {
  members: TeamMember[];
  invitations: PendingInvitation[];
}) {
  const { organization, user } = useWorkspace();
  const canManage = useCan("members.manage");
  const [pending, startTransition] = useTransition();

  function run(action: () => Promise<{ ok: boolean; error?: { message: string } }>, success: string) {
    startTransition(async () => {
      const result = await action();
      if (result.ok) toast.success(success);
      else toast.error(result.error?.message ?? "Something went wrong.");
    });
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-4">
          <div className="space-y-1.5">
            <CardTitle>Members</CardTitle>
            <CardDescription>
              {members.length} {members.length === 1 ? "member" : "members"} in {organization.name}.
              {!canManage && " Only admins can change roles or invite people."}
            </CardDescription>
          </div>
          {canManage && <InviteMemberDialog />}
        </CardHeader>
        <CardContent>
          {members.length === 0 ? (
            <EmptyState icon={UsersIcon} title="No members" description="Invite your team to get started." />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Member</TableHead>
                  <TableHead className="hidden md:table-cell">Joined</TableHead>
                  <TableHead className="w-44">Role</TableHead>
                  {canManage && <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {members.map((member) => {
                  const isSelf = member.uid === user.uid;
                  const name = member.displayName ?? member.email ?? member.uid;
                  return (
                    <TableRow key={member.uid}>
                      <TableCell>
                        <div className="font-medium">
                          {name}
                          {isSelf && <span className="text-muted-foreground font-normal"> (you)</span>}
                        </div>
                        {member.displayName && member.email && (
                          <div className="text-muted-foreground text-sm">{member.email}</div>
                        )}
                      </TableCell>
                      <TableCell className="text-muted-foreground hidden md:table-cell">
                        {dateFormat.format(new Date(member.joinedAt))}
                      </TableCell>
                      <TableCell>
                        {canManage ? (
                          <Select
                            value={member.role}
                            disabled={pending}
                            onValueChange={(role) => {
                              if (!isRole(role)) return;
                              run(
                                () => changeRoleAction({ orgId: organization.id, uid: member.uid, role }),
                                `${name} is now ${ROLE_LABELS[role]}`,
                              );
                            }}
                          >
                            <SelectTrigger aria-label={`Role for ${name}`} className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ROLES.map((role) => (
                                <SelectItem key={role} value={role}>
                                  {ROLE_LABELS[role]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <Badge variant="secondary">{ROLE_LABELS[member.role]}</Badge>
                        )}
                      </TableCell>
                      {canManage && (
                        <TableCell>
                          {!isSelf && (
                            <ConfirmButton
                              label={`Remove ${name}`}
                              title={`Remove ${name}?`}
                              description="They will lose access to this organization immediately."
                              confirmLabel="Remove member"
                              disabled={pending}
                              onConfirm={() =>
                                run(
                                  () => removeMemberAction({ orgId: organization.id, uid: member.uid }),
                                  `${name} was removed`,
                                )
                              }
                            />
                          )}
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {canManage && (
        <Card>
          <CardHeader>
            <CardTitle>Pending invitations</CardTitle>
            <CardDescription>Invitations expire after 7 days and can be used once.</CardDescription>
          </CardHeader>
          <CardContent>
            {invitations.length === 0 ? (
              <EmptyState
                icon={MailIcon}
                title="No pending invitations"
                description="Invitations you create appear here until they're accepted, revoked or expire."
                className="py-10"
              />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Email</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead className="hidden md:table-cell">Expires</TableHead>
                    <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invitations.map((invite) => (
                    <TableRow key={invite.id}>
                      <TableCell className="font-medium">{invite.email}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{ROLE_LABELS[invite.role]}</Badge>
                      </TableCell>
                      <TableCell className="text-muted-foreground hidden md:table-cell">
                        {dateFormat.format(new Date(invite.expiresAt))}
                      </TableCell>
                      <TableCell>
                        <ConfirmButton
                          label={`Revoke invitation for ${invite.email}`}
                          title="Revoke invitation?"
                          description={`The link sent to ${invite.email} will stop working.`}
                          confirmLabel="Revoke"
                          disabled={pending}
                          onConfirm={() =>
                            run(
                              () => revokeInvitationAction({ orgId: organization.id, inviteId: invite.id }),
                              "Invitation revoked",
                            )
                          }
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
