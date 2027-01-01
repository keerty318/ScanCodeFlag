"use client";

import { useEffect, useState } from "react";
import { toScanView, type ScanView } from "@/lib/scans/view";
import { OrgCollectionReader } from "@/repositories/org-collection-reader";

/**
 * Real-time scan data via Firestore listeners (Security Rules apply). The
 * server-rendered `initial` value shows immediately; listener updates replace
 * it. Listener errors keep the last data and surface `error`.
 */

const reader = () => new OrgCollectionReader("scans");

export function useLiveScans(organizationId: string, initial: ScanView[]) {
  const [scans, setScans] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  useEffect(
    () =>
      reader().subscribe(
        organizationId,
        { sort: { field: "createdAt", direction: "desc" }, limit: 50 },
        (items) => {
          setScans(items.map((s) => toScanView(s.id, s)));
          setError(null);
        },
        () => setError("Live updates are unavailable. Refresh to see the latest status."),
      ),
    [organizationId],
  );
  return { scans, error };
}

export function useLiveScan(organizationId: string, scanId: string, initial: ScanView) {
  const [scan, setScan] = useState<ScanView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  useEffect(
    () =>
      reader().subscribeDoc(
        organizationId,
        scanId,
        (item) => {
          setScan(item ? toScanView(item.id, item) : null);
          setError(null);
        },
        () => setError("Live updates are unavailable. Refresh to see the latest status."),
      ),
    [organizationId, scanId],
  );
  return { scan, error };
}
