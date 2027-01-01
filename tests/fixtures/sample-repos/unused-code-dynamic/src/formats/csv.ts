export function run(rows: string[]): string {
  return rows.join(",");
}

function stale(): string {
  return "nothing calls this, inside or outside the module";
}
