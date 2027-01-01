import { USAGE_TEMPLATE_FILE_NAME, usageTemplateCsv } from "@/domain/usage/template";

/** Downloadable CSV template (static content; contains no organization data). */
export function GET() {
  return new Response(usageTemplateCsv(), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${USAGE_TEMPLATE_FILE_NAME}"`,
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
