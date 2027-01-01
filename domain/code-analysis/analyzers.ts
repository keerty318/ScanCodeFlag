import { pythonModuleName, resolvePythonImport, summarizePython } from "@/domain/code-analysis/python";
import { isCssFile, isHtmlFile, summarizeCss, summarizeHtml } from "@/domain/code-analysis/web";
import { isJavaScriptLike, summarizeModule, summarizeText, type AnalyzedLanguage, type FileSummary, type ModuleSummary } from "@/domain/code-analysis/summary";

/**
 * Language analyzers. Each one turns a file into a ModuleSummary and says how
 * its imports resolve and which files its frameworks load by convention. The
 * scan pipeline and the cross-file pass only talk to this registry, so a new
 * language is added here without touching them.
 */
export interface LanguageAnalyzer {
  id: string;
  languages: readonly AnalyzedLanguage[];
  handles(path: string): boolean;
  summarize(path: string, text: string): ModuleSummary;
  /** Whether ScanCodeFlag can propose automatic deletions for this language. */
  autoCleanup: boolean;
  /** Files loaded by naming or location (frameworks, tooling, tests): never reported as unused files. */
  conventions: readonly string[];
}

/** JavaScript/TypeScript conventions (Next.js, tooling, tests…). */
export const JS_CONVENTIONS = [
  "**/app/**/{page,layout,template,loading,error,global-error,not-found,forbidden,unauthorized,default,route,head,opengraph-image,twitter-image,icon,apple-icon,sitemap,robots,manifest}.{js,jsx,ts,tsx,mjs}",
  "**/pages/**",
  "**/routes/**",
  "**/api/**",
  "**/{middleware,proxy,instrumentation,instrumentation-client}.{js,ts,mjs,mts}",
  "**/*.config.{js,cjs,mjs,ts,cts,mts}",
  "**/.*rc.{js,cjs,mjs,ts}",
  "**/{index,main,app,server,client,entry,bootstrap,cli,worker,service-worker,sw}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  "**/{bin,scripts,public,static,assets,vendor}/**",
  "**/functions/**",
  "**/{tests,test,__tests__,__mocks__,e2e,cypress,spec,fixtures,stories,.storybook}/**",
  "**/*.{test,spec,stories,story,e2e,bench}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  "**/{setup,global-setup,global-teardown,setupTests}*.{js,ts,mjs,cjs}",
  "**/{migrations,seeds,seed,plugins,hooks,locales,i18n}/**",
];

/** Python conventions (packages, Django/Flask/FastAPI layout, tooling, tests). */
export const PYTHON_CONVENTIONS = [
  "**/__init__.py",
  "**/__main__.py",
  "**/{conftest,setup,manage,wsgi,asgi,noxfile,fabfile,tasks,app,main,server,run,cli,celery,gunicorn.conf}.py",
  "**/{settings,settings_*,urls,admin,apps,models,views,serializers,signals,forms,schemas,routers,dependencies,tasks,consumers,routing}.py",
  "**/{migrations,tests,test,scripts,bin,alembic,docs,management,commands,templatetags,plugins,fixtures}/**",
  "**/test_*.py",
  "**/*_test.py",
];

export const javascriptAnalyzer: LanguageAnalyzer = {
  id: "javascript-typescript",
  languages: ["javascript", "typescript"],
  handles: isJavaScriptLike,
  summarize: summarizeModule,
  autoCleanup: true,
  conventions: JS_CONVENTIONS,
};

export const pythonAnalyzer: LanguageAnalyzer = {
  id: "python",
  languages: ["python"],
  handles: (path) => /\.py$/i.test(path),
  summarize: summarizePython,
  autoCleanup: false,
  conventions: PYTHON_CONVENTIONS,
};

export const ANALYZERS: readonly LanguageAnalyzer[] = [javascriptAnalyzer, pythonAnalyzer];

export function analyzerFor(path: string): LanguageAnalyzer | null {
  return ANALYZERS.find((a) => a.handles(path)) ?? null;
}

/** The analyzer that produced a summary (older summaries have no language: JavaScript/TypeScript). */
export function analyzerOf(summary: Pick<ModuleSummary, "language">): LanguageAnalyzer {
  return summary.language === "python" ? pythonAnalyzer : javascriptAnalyzer;
}

export function summarizeFile(path: string, text: string): FileSummary {
  const analyzer = analyzerFor(path);
  if (analyzer) return analyzer.summarize(path, text);
  if (isHtmlFile(path)) return summarizeHtml(path, text);
  if (isCssFile(path)) return summarizeCss(path, text);
  return summarizeText(path, text);
}

export { pythonModuleName, resolvePythonImport };
