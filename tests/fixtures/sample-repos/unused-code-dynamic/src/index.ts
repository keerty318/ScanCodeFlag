export async function load(name: string): Promise<unknown> {
  return import(`./formats/${name}`);
}

load(process.argv[2] ?? "csv");
