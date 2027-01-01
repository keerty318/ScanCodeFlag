export class AuditLogSubscriber {
  afterInsert(): string {
    return "audit";
  }
}
