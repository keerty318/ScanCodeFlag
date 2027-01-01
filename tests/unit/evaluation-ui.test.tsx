import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  BinaryMatrix,
  ConfusionMatrixTable,
  DurationChart,
  MetricHistoryChart,
  RatioBar,
  endLabels,
  shortDuration,
} from "@/components/evaluation/charts";

describe("evaluation charts", () => {
  const points = [
    { label: "#1", precision: 0.75, recall: 0.6, f1: 2 / 3 },
    { label: "#2", precision: 1, recall: 1, f1: 1 },
  ];

  it("plots precision, recall and F1 with a legend, tooltips and a data table", () => {
    const { container } = render(<MetricHistoryChart points={points} />);
    expect(screen.getByRole("img", { name: /precision, recall and F1/i })).toBeInTheDocument();
    expect(container.querySelectorAll("polyline")).toHaveLength(3);
    expect([...container.querySelectorAll("circle title")].map((t) => t.textContent)).toContain(
      "#1 · Recall: 60.0%",
    );
    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((c) => c.textContent),
    ).toEqual(["Scan", "Precision", "Recall", "F1"]);
    expect(within(table).getByRole("row", { name: /#1/ })).toHaveTextContent("75.0%60.0%66.7%");
  });

  it("needs two scans for a trend", () => {
    render(<MetricHistoryChart points={points.slice(0, 1)} />);
    expect(screen.getByText(/at least two evaluated scans/)).toBeInTheDocument();
  });

  it("spaces end labels so coinciding values never overlap", () => {
    const labels = endLabels({ label: "#2", precision: 1, recall: 1, f1: 1 }, () => 16);
    expect(labels.map((l) => l.y)).toEqual([16, 29, 42]);
    const apart = endLabels(
      { label: "x", precision: 0.2, recall: 0.9, f1: null },
      (v) => 200 - v * 100,
    );
    expect(apart.map((l) => l.text)).toEqual(["Recall 90%", "Precision 20%"]);
  });

  it("draws one bar per measured scan and marks unmeasured ones", () => {
    const { container } = render(
      <DurationChart
        scans={[
          { label: "#1", durationMs: 4200 },
          { label: "#2", durationMs: null },
          { label: "#3", durationMs: 3100 },
        ]}
      />,
    );
    expect(container.querySelectorAll("path")).toHaveLength(2);
    expect(screen.getByText("n/a")).toBeInTheDocument();
    const table = screen.getByRole("table");
    expect(within(table).getByRole("row", { name: /#2/ })).toHaveTextContent("not measured");
    expect(within(table).getByRole("row", { name: /#1/ })).toHaveTextContent("4.2 s");
  });

  it("explains when no durations exist", () => {
    render(<DurationChart scans={[{ label: "#1", durationMs: null }]} />);
    expect(screen.getByText("No measured scan durations yet.")).toBeInTheDocument();
  });

  it("formats durations precisely", () => {
    expect(shortDuration(0)).toBe("0");
    expect(shortDuration(850)).toBe("850 ms");
    expect(shortDuration(2500)).toBe("2.5 s");
    expect(shortDuration(4000)).toBe("4 s");
    expect(shortDuration(65_000)).toBe("1m 5s");
  });

  it("renders the confusion matrix with row totals and marks the diagonal", () => {
    render(
      <ConfusionMatrixTable
        actualLabels={["active", "unused"]}
        predictedLabels={["active", "unused", "not_analysed"]}
        matrix={[
          [3, 1, 0],
          [0, 1, 1],
        ]}
        labelFor={(l) => l.toUpperCase()}
      />,
    );
    const rows = screen.getAllByRole("row");
    expect(
      within(rows[0]!)
        .getAllByRole("columnheader")
        .map((c) => c.textContent),
    ).toEqual(["Expected ↓ / Predicted →", "ACTIVE", "UNUSED", "NOT_ANALYSED", "Total"]);
    expect(rows[1]).toHaveTextContent("ACTIVE3 (correct)104");
    expect(rows[2]).toHaveTextContent("UNUSED01 (correct)12");
    expect(within(rows[1]!).getAllByRole("cell")[0]).toHaveAttribute(
      "title",
      "Expected ACTIVE, predicted ACTIVE: 3",
    );
  });

  it("renders the binary matrix cells", () => {
    render(<BinaryMatrix tp={8} fp={1} fn={2} tn={3} />);
    expect(screen.getByRole("row", { name: /Actually stale/ })).toHaveTextContent(
      "8True positives",
    );
    expect(screen.getByRole("row", { name: /Actually stale/ })).toHaveTextContent(
      "2False negatives",
    );
    expect(screen.getByRole("row", { name: /Not stale/ })).toHaveTextContent("1False positives");
    expect(screen.getByRole("row", { name: /Not stale/ })).toHaveTextContent("3True negatives");
  });

  it("shows undefined ratios as a dash", () => {
    render(<RatioBar value={null} label="Unused precision" />);
    expect(screen.getByLabelText("Unused precision: —")).toHaveTextContent("—");
  });
});
