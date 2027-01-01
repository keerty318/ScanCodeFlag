function Injectable(): ClassDecorator {
  return () => undefined;
}

@Injectable()
export class AuditService {
  record(event: string): string {
    return event;
  }
}
