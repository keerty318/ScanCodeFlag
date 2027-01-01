import { PageSkeleton } from "@/components/shared/page-skeleton";

export default function Loading() {
  return (
    <div className="mx-auto w-full max-w-6xl flex-1 px-4 py-16 sm:px-6">
      <PageSkeleton />
    </div>
  );
}
