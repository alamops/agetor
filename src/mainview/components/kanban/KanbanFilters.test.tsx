// The Tasks panel's filters: the search has a row of its own, and every control
// shrinks to its cell instead of widening the panel.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { KanbanFilters } from "./KanbanFilters.tsx";

const noop = () => {};

function html(): string {
  return renderToStaticMarkup(
    <KanbanFilters
      textQuery=""
      onTextQueryChange={noop}
      repoFilter={[]}
      onRepoFilterChange={noop}
      statusFilter={[]}
      onStatusFilterChange={noop}
      archivedView="active"
      onArchivedViewChange={noop}
      harnessFilter={[]}
      onHarnessFilterChange={noop}
      typeFilter={[]}
      onTypeFilterChange={noop}
      projects={[]}
      harnesses={[]}
      taskAgentIds={[]}
    />,
  );
}

test("the filters are a grid whose cells can shrink", () => {
  const markup = html();
  expect(markup).toContain("grid-cols-2");
  expect(markup).toContain("[&amp;&gt;*]:min-w-0");
  expect(markup).toContain("col-span-2");
});
