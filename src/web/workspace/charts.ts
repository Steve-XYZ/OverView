import { init, use, type EChartsType } from "echarts/core";
import { BarChart, LineChart, ScatterChart, HeatmapChart, TreemapChart, SankeyChart, GraphChart, ThemeRiverChart } from "echarts/charts";
import { GridComponent, LegendComponent, TooltipComponent, VisualMapComponent, DataZoomComponent, SingleAxisComponent, AriaComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsOption } from "echarts";
import type { Analytics } from "../../intelligence/analytics.ts";
import { palettes } from "../../intelligence/analytics.ts";
import { displayMetric } from "../../intelligence/reports.ts";

use([BarChart, LineChart, ScatterChart, HeatmapChart, TreemapChart, SankeyChart, GraphChart, ThemeRiverChart,
  GridComponent, LegendComponent, TooltipComponent, VisualMapComponent, DataZoomComponent, SingleAxisComponent, AriaComponent, CanvasRenderer]);

const charts = new Map<HTMLElement, EChartsType>();
const observers = new Map<HTMLElement, ResizeObserver>();
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export const activityNames = ["Commits", "PR merges", "Reviews", "Issues"];
const axisDate = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });

const themeValue = (key: string) => getComputedStyle(document.documentElement).getPropertyValue(key).trim();
const colors = () => [themeValue("--mint"), themeValue("--cyan"), themeValue("--peach"), themeValue("--rose"), ...palettes.slice(4)];
type Click = { name?: string; seriesName?: string; data?: unknown; dataIndex?: number; value?: unknown };

export function clearCharts(): void {
  for (const instance of charts.values()) instance.dispose();
  for (const observer of observers.values()) observer.disconnect();
  charts.clear();
  observers.clear();
}

export function chart(target: HTMLElement, label: string, option: EChartsOption, onClick?: (point: Click) => void): void {
  target.setAttribute("role", "img");
  target.setAttribute("aria-label", label);
  const observer = new ResizeObserver(() => {
    if (!target.isConnected || target.clientWidth < 1 || target.clientHeight < 1) return;
    const existing = charts.get(target);
    if (existing) {
      existing.resize();
      return;
    }
    const instance = init(target, undefined, { renderer: "canvas" });
    charts.set(target, instance);
    const axis = { axisLabel: { color: themeValue("--muted"), fontSize: 11, hideOverlap: true },
      axisLine: { lineStyle: { color: themeValue("--line") } }, axisTick: { show: false },
      splitLine: { lineStyle: { color: themeValue("--soft-line") } } };
    instance.setOption({
      animation: !matchMedia("(prefers-reduced-motion: reduce)").matches,
      animationDuration: 320,
      color: colors(), textStyle: { color: themeValue("--sub"), fontFamily: "Manrope, sans-serif" },
      grid: { left: 39, right: 12, top: 16, bottom: 32 },
      tooltip: { trigger: "item", renderMode: "richText", confine: true,
        backgroundColor: themeValue("--panel-strong"), borderColor: themeValue("--line"), textStyle: { color: themeValue("--text"), fontSize: 11 } },
      ...option,
      ...(option.xAxis && !Array.isArray(option.xAxis) ?
        { xAxis: { ...axis, ...option.xAxis, axisLabel: { ...axis.axisLabel, ...option.xAxis.axisLabel } } } : {}),
      ...(option.yAxis && !Array.isArray(option.yAxis) ?
        { yAxis: { ...axis, ...option.yAxis, axisLabel: { ...axis.axisLabel, ...option.yAxis.axisLabel } } } : {}),
    });
    if (onClick) instance.on("click", (event) => onClick(event as Click));
  });
  observers.set(target, observer);
  observer.observe(target);
}

export function deliveryTrend(target: HTMLElement, data: Analytics, click: (day: string) => void): void {
  const zoom = data.daily.length > 60;
  const activeDays = data.daily.filter((day) => day.counts.some((count) => count > 0)).length;
  const columns = zoom || activeDays < data.daily.length / 3;
  const series: NonNullable<EChartsOption["series"]> = activityNames.map((name, index) => {
    const common = {
      name, stack: "observed",
      data: data.daily.map((item) => (item.counts[index] ?? 0) > 0 || item.sourceKnown[index] ? item.counts[index] ?? 0 : null),
    };
    return columns
      ? { ...common, type: "bar", barMaxWidth: 14, emphasis: { focus: "series" } }
      : { ...common, type: "line", areaStyle: { opacity: 0.15 }, symbolSize: 4, showSymbol: false,
          lineStyle: { width: 2 }, emphasis: { focus: "series" } };
  });
  chart(target, "Daily observed commits, pull request merges, reviews and issues. The daily evidence table provides the same records.", {
    tooltip: { trigger: "axis", renderMode: "richText", confine: true },
    xAxis: { type: "category", boundaryGap: columns, data: data.daily.map((item) => item.day),
      axisLabel: { formatter: (value: string) => axisDate.format(new Date(`${value}T00:00:00Z`)),
        color: themeValue("--muted"), fontSize: 11, hideOverlap: true } },
    yAxis: { type: "value", minInterval: 1 },
    ...(zoom ? { dataZoom: [
      { type: "inside", filterMode: "none" },
      { type: "slider", bottom: 2, height: 13, showDetail: false, showDataShadow: false,
        borderColor: themeValue("--line"), backgroundColor: themeValue("--base"),
        fillerColor: themeValue("--mint-bg"), handleStyle: { color: themeValue("--mint"), borderColor: themeValue("--line") },
        brushSelect: false },
    ], grid: { left: 39, right: 12, top: 16, bottom: 47 } } : {}),
    series,
  }, (point) => { if (point.name) click(point.name); });
}

export function hourChart(target: HTMLElement, data: Analytics, click: (weekday: string, hour: number) => void): void {
  const values = data.hour.flatMap(({ key, value }) => {
    const [day, hour] = key.split(":");
    const index = weekdays.indexOf(day ?? "");
    return index < 0 ? [] : [[Number(hour), index, value]];
  });
  chart(target, "Observed events by hour of week. The hour table provides keyboard access.", {
    xAxis: { type: "category", data: Array.from({ length: 24 }, (_, hour) => String(hour)),
      axisLabel: { interval: 3, color: themeValue("--muted"), fontSize: 10 } },
    yAxis: { type: "category", data: weekdays, inverse: true },
    visualMap: { show: false, min: 0, max: Math.max(1, ...values.map((value) => value[2] ?? 0)), calculable: false,
      inRange: { color: [themeValue("--mint-bg"), themeValue("--mint")] } },
    series: [{ type: "heatmap", data: values, itemStyle: { borderColor: themeValue("--panel"), borderWidth: 2 } }],
    grid: { left: 33, right: 5, top: 8, bottom: 24 },
  }, (point) => {
    if (!Array.isArray(point.value)) return;
    click(weekdays[Number(point.value[1])] ?? "", Number(point.value[0]));
  });
}

export function distribution(target: HTMLElement, data: Analytics, id: string, open: () => void): void {
  const metric = data.catalog.find((item) => item.id === id);
  const values = data.values[id];
  if (!metric || !values) return;
  chart(target, `${metric.title} distribution`, {
    xAxis: { type: "category", data: values.histogram.map((entry) => displayMetric(entry.start, "hours")) },
    yAxis: { type: "value", minInterval: 1 },
    series: [{ type: "bar", name: metric.title, data: values.histogram.map((entry) => entry.count),
      itemStyle: { borderRadius: [3, 3, 0, 0] }, barMaxWidth: 28 }],
  }, open);
}

export function repositoryMap(target: HTMLElement, data: Analytics, select: (key: string) => void): void {
  const projects = data.projects.map((project) => ({
    name: project.name, children: project.repositories.flatMap((key) => {
      const repo = data.repositories.find((entry) => entry.key === key);
      const value = repo?.counts.reduce((acc, count) => acc + count, 0) ?? 0;
      return repo && value ? [{ name: repo.label, value, key }] : [];
    }),
  })).filter((item) => item.children.length);
  chart(target, "Repository activity by project and observed event volume.", {
    color: palettes,
    series: [{ type: "treemap", data: projects, roam: false, nodeClick: false, breadcrumb: { show: false },
      upperLabel: { show: true, height: 22, color: themeValue("--text"), fontSize: 10 },
      label: { fontSize: 11, color: "#15241e" },
      itemStyle: { borderColor: themeValue("--panel"), borderWidth: 2, gapWidth: 2 },
      left: 0, right: 0, top: 0, bottom: 0 }],
  }, (point) => {
    const key = (point.data as { key?: string } | undefined)?.key;
    if (key) select(key);
  });
}

export function scatter(target: HTMLElement, label: string, axes: [string, string],
  data: { name: string; value: [number, number, number]; key: string }[], open?: (key: string) => void,
  frontier = false): void {
  const eligible = data.filter((item) => item.value[2] >= 5);
  const frontierPoints = eligible.filter((candidate) => !eligible.some((other) =>
    other.value[0] <= candidate.value[0] && other.value[1] <= candidate.value[1] &&
    (other.value[0] < candidate.value[0] || other.value[1] < candidate.value[1])));
  chart(target, label, {
    xAxis: { type: "value", name: axes[0], nameLocation: "middle", nameGap: 24, nameTextStyle: { color: themeValue("--muted") } },
    yAxis: { type: "value", name: axes[1], nameGap: 7, nameTextStyle: { color: themeValue("--muted") } },
    grid: { left: 44, right: 14, top: 31, bottom: 44 },
    series: [{ type: "scatter", data, symbolSize: (value) => Math.max(7, Math.min(31, Math.sqrt(Number(value[2])) * 3)) },
      ...(frontier && frontierPoints.length > 1 ? [{ type: "line" as const, name: "Observed Pareto frontier", silent: true,
        symbol: "none", data: frontierPoints.sort((a, b) => a.value[0] - b.value[0]).map((entry) => entry.value.slice(0, 2)),
        lineStyle: { type: "dashed" as const, width: 1 } }] : [])],
  }, (point) => {
    const key = (point.data as { key?: string } | undefined)?.key;
    if (key) open?.(key);
  });
}

export function projectStream(target: HTMLElement, data: Analytics, click: (id: string) => void): void {
  const [project] = data.projectSeries;
  if (project && data.projectSeries.length === 1) {
    chart(target, `Daily activity recorded for ${project.name}`, {
      xAxis: { type: "category", data: data.daily.map((day) => day.day),
        axisLabel: { formatter: (value: string) => axisDate.format(new Date(`${value}T00:00:00Z`)) } },
      yAxis: { type: "value", minInterval: 1 },
      series: [{ type: "bar", name: project.name, barMaxWidth: 18, data: project.days.map((value, index) =>
        value || data.daily[index]?.known ? value : null) }],
    }, () => click(project.id));
    return;
  }
  chart(target, "Project activity stream over the selected range", {
    singleAxis: { type: "time", bottom: 27, top: 13, left: 10, right: 10,
      axisLabel: { color: themeValue("--muted"), fontSize: 10 } },
    series: [{ type: "themeRiver", label: { show: false }, boundaryGap: ["5%", "5%"],
      data: data.projectSeries.flatMap((project) => data.daily.map((day, index) =>
        [day.day, project.days[index] ?? 0, project.name])) }],
  }, (point) => {
    const name = Array.isArray(point.data) ? point.data[2] : point.name;
    const project = data.projectSeries.find((entry) => entry.name === name);
    if (project) click(project.id);
  });
}

export function flowMap(target: HTMLElement, data: Analytics): void {
  const names = [...new Set(data.flows.flatMap((entry) => [entry.source, entry.target]))];
  chart(target, "Observed links between issues, commits, pull request merges, tagged releases, and production deployments", {
    series: [{ type: "sankey", data: names.map((name) => ({ name })), links: data.flows,
      left: 8, right: 128, top: 8, bottom: 12, nodeAlign: "left", draggable: false,
      label: { color: themeValue("--text"), fontSize: 10 },
      lineStyle: { color: "gradient", opacity: 0.43 }, emphasis: { focus: "adjacency" } }],
  });
}

export function cumulativeFlow(target: HTMLElement, data: Analytics, open: () => void): void {
  chart(target, "Cumulative closed and in-progress pull requests from the observed cohort", {
    xAxis: { type: "category", boundaryGap: false, data: data.cumulative.map((entry) => entry.day),
      axisLabel: { formatter: (value: string) => axisDate.format(new Date(`${value}T00:00:00Z`)) } },
    yAxis: { type: "value", minInterval: 1 },
    series: (["closed", "wip"] as const).map((status) => ({
      name: status === "closed" ? "Closed" : "In progress", type: "line", stack: "cohort",
      showSymbol: false, areaStyle: { opacity: 0.24 }, emphasis: { focus: "series" },
      data: data.cumulative.map((entry) => entry[status]),
    })),
  }, open);
}

export function waterfall(target: HTMLElement, data: Analytics): void {
  if (data.session === null) return;
  const start = data.session.at;
  const entries = data.trace.slice(0, 50);
  const names = entries.map((entry, index) => `${index + 1} ${entry.kind}`);
  const startFor = (event: Analytics["trace"][number]) =>
    Math.max(0, event.at - start - (event.kind === "turn" ? event.numbers.duration ?? 0 : 0));
  const markers = entries.map((entry, index) => [startFor(entry) / 1000, index]);
  chart(target, "Execution waterfall with timed spans and point events", {
    grid: { left: 93, right: 20, top: 8, bottom: 37 },
    xAxis: { type: "value", name: "Seconds from session start", nameLocation: "middle", nameGap: 22,
      nameTextStyle: { color: themeValue("--muted"), fontSize: 10 } },
    yAxis: { type: "category", inverse: true, data: names },
    dataZoom: [{ type: "inside", yAxisIndex: 0, startValue: 0, endValue: Math.min(entries.length - 1, 12), zoomOnMouseWheel: false, moveOnMouseWheel: true }],
    series: [{ type: "bar", stack: "time", data: entries.map((entry) => startFor(entry) / 1000), itemStyle: { color: "transparent" }, silent: true },
      { type: "bar", stack: "time", name: "Duration in seconds", data: entries.map((entry) =>
        "duration" in entry.numbers && entry.numbers.duration !== undefined ? entry.numbers.duration / 1000 : null),
      itemStyle: { borderRadius: 2 }, barMaxWidth: 11 },
      { type: "scatter", name: "Recorded event", data: markers, symbolSize: 5 }],
  });
}
