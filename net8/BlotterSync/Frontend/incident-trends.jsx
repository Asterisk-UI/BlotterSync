import React, { useEffect, useState } from "react";
import { when } from "./api";
import { Button } from "./workspace-views";

const number = new Intl.NumberFormat("en-PH");
const percent = new Intl.NumberFormat("en-PH", {
  style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero",
});

function dateLabel(start, end, showYear = false) {
  const startLabel = when(start + "T00:00:00Z", {
    year: showYear && start.slice(0, 4) !== end.slice(0, 4) ? "numeric" : undefined,
  });
  const endLabel = when(end + "T00:00:00Z", { year: showYear ? "numeric" : undefined });
  return start === end ? endLabel : startLabel + " – " + endLabel;
}

export function IncidentTrends({ call, categories, demo }) {
  const [days, setDays] = useState("28");
  const [category, setCategory] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState(null);
  const query = new URLSearchParams({ days });
  if (category) query.set("categoryId", category);
  const url = "/api/staff/incident-trends?" + query;
  const visibleResult = result?.url === url && result?.refresh === refresh ? result : null;

  useEffect(() => {
    const controller = new AbortController();
    call(url, { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) setResult({ url, refresh, data });
      })
      .catch(error => {
        if (!controller.signal.aborted) setResult({ url, refresh, error: error.message });
      });
    return () => controller.abort();
  }, [call, url, refresh]);

  return <section className="grid gap-4" aria-labelledby="trends-heading">
    <div className="standalone-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="trends-heading" className="m-0 text-xl">Incident trends</h2>
          <p className="mt-2 mb-0 text-sm text-desk-muted">Counts use incident dates through yesterday in Philippine time. Archived records are excluded.</p>
          {demo && <p className="mt-2 mb-0 text-sm font-semibold text-desk-muted">Demo data · Synthetic records</p>}
        </div>
        <Button onClick={() => setRefresh(refresh + 1)} disabled={!visibleResult}>
          {visibleResult?.error ? "Retry" : "Refresh"}
        </Button>
      </div>
      <div className="mt-5 grid gap-3 sm:grid-cols-[10rem_minmax(0,18rem)]">
        <label className="standalone-field">Reporting period
          <select value={days} onChange={event => setDays(event.target.value)}>
            <option value="7">Last 7 days</option>
            <option value="28">Last 4 weeks</option>
            <option value="84">Last 12 weeks</option>
          </select>
        </label>
        <label className="standalone-field">Incident category
          <select value={category} onChange={event => setCategory(event.target.value)}>
            <option value="">All categories</option>
            {categories.map(item => <option key={item.categoryId} value={item.categoryId}>{item.name}</option>)}
          </select>
        </label>
      </div>
    </div>
    <div role="status" className={visibleResult ? "sr-only" : "standalone-panel text-desk-muted"}>
      {!visibleResult ? "Loading incident trends…" : visibleResult.data
        ? number.format(visibleResult.data.current.total) + " recorded incidents in the selected period."
        : ""}
    </div>
    {visibleResult?.error && <p className="error-banner m-0" role="alert">{visibleResult.error}</p>}
    {visibleResult?.data && <TrendResults data={visibleResult.data} />}
  </section>;
}

function TrendResults({ data }) {
  const { current, previous, buckets, categories, statuses } = data;
  const difference = current.total - previous.total;
  const comparison = difference === 0 ? "No change" : (difference > 0 ? "+" : "") + number.format(difference);
  const detail = previous.total > 0
    ? percent.format(difference / previous.total) + " vs. previous period"
    : previous.total === 0 && current.total > 0 ? "Previous period had zero incidents" : "Same as previous period";
  const maximum = Math.max(1, ...buckets.map(bucket => bucket.count));

  return <>
    <dl className="m-0 grid gap-3 sm:grid-cols-3">
      <TrendMetric label="Recorded incidents" value={number.format(current.total)} detail={dateLabel(current.start, current.end, true)} />
      <TrendMetric label="Previous period" value={number.format(previous.total)} detail={dateLabel(previous.start, previous.end, true)} />
      <TrendMetric label="Change in records" value={comparison} detail={detail} />
    </dl>
    <section className="standalone-panel">
      <h3 className="m-0 text-base">Incidents by {buckets[0].start === buckets[0].end ? "day" : "week"}</h3>
      {current.total === 0 && <p className="mb-0 text-sm text-desk-muted">No incidents match this period and category.</p>}
      <ol className="mt-4 mb-0 grid list-none gap-2 p-0">
        {buckets.map(bucket => <li key={bucket.start} className="trend-chart-row">
          <span>{dateLabel(bucket.start, bucket.end)}</span>
          <div className="trend-bar-track" aria-hidden="true">
            <div className="trend-bar-fill" style={{ width: (100 * bucket.count / maximum) + "%" }} />
          </div>
          <strong>{number.format(bucket.count)}</strong>
        </li>)}
      </ol>
    </section>
    {current.total > 0 && <div className="grid gap-4 md:grid-cols-2">
      <Breakdown title="Incident categories" items={categories} total={current.total} />
      <Breakdown title="Current case status" items={statuses} total={current.total} />
    </div>}
  </>;
}

function TrendMetric({ label, value, detail }) {
  return <div className="standalone-panel min-w-0">
    <dt className="text-sm font-semibold text-desk-muted">{label}</dt>
    <dd className="mx-0 mt-1 break-words text-2xl font-bold tabular-nums">{value}</dd>
    <dd className="mx-0 mt-1 text-sm text-desk-muted">{detail}</dd>
  </div>;
}

function Breakdown({ title, items, total }) {
  return <section className="standalone-panel min-w-0">
    <h3 className="m-0 text-base">{title}</h3>
    <ul className="mt-4 mb-0 grid list-none gap-3 p-0">
      {items.map(item => <li key={item.id ?? item.name} className="grid gap-1.5 text-sm">
        <div className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 wrap-break-word">{item.name}</span>
          <strong className="tabular-nums">{number.format(item.count)}</strong>
        </div>
        <div className="trend-bar-track" aria-hidden="true">
          <div className="trend-bar-fill" style={{ width: (100 * item.count / total) + "%" }} />
        </div>
      </li>)}
    </ul>
  </section>;
}
