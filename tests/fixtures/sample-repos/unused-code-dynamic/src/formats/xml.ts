export function run(rows: string[]): string {
  return `<rows>${rows.map((r) => `<row>${r}</row>`).join("")}</rows>`;
}
