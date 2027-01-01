function Entity(): ClassDecorator {
  return () => undefined;
}

@Entity()
export class User {
  id = 0;
}
