import "./setup-dom.ts";
import { test, expect, afterEach } from "bun:test";
import { render, fireEvent, cleanup } from "@testing-library/react";
import { CompositionWorkspace } from "../src/Workspace.tsx";

afterEach(cleanup);
test("an agent draft is inert until accepted, attributed, undoable and scoped", () => {
  const v = render(
    <CompositionWorkspace scope="team-A" proposals={[{ source: "event-17", text: "<script>not executable</script>" }]} />,
  );
  const click = (name: string) => fireEvent.click(v.getByRole("button", { name }));
  expect(v.container.querySelector("article")).toBeNull();
  click("Review agent text");
  click("Reject");
  expect(v.container.querySelector("article")).toBeNull();
  click("Review agent text");
  click("Add as draft");
  expect(v.getByText("Adapted from event-17")).toBeTruthy();
  expect(v.container.querySelector("script")).toBeNull();
  click("Undo");
  expect(v.container.querySelector("article")).toBeNull();
  click("Redo");
  expect(v.container.querySelector("article")).toBeTruthy();
  v.rerender(<CompositionWorkspace scope="team-B" />);
  expect(v.container.querySelector("article")).toBeNull();
  v.rerender(<CompositionWorkspace scope="team-A" />);
  expect(v.getByText("Adapted from event-17")).toBeTruthy();
});

test("a concurrent deletion pauses autosave and preserves the local draft across navigation", () => {
  const v = render(<CompositionWorkspace scope="conflict" />);
  const key = "astryx:composition:1:conflict";
  const add = () => fireEvent.click(v.getByRole("button", { name: "Note" }));
  add();
  expect(localStorage.getItem(key)).toBeTruthy();
  localStorage.removeItem(key);
  add();
  expect(localStorage.getItem(key)).toBeNull();
  expect(v.getByText(/Saving paused/)).toBeTruthy();
  v.rerender(<CompositionWorkspace scope="elsewhere" />);
  expect(v.container.querySelectorAll("article")).toHaveLength(0);
  v.rerender(<CompositionWorkspace scope="conflict" />);
  expect(v.container.querySelectorAll("article")).toHaveLength(2);
  expect(v.getByText("Download local copy")).toBeTruthy();
  add();
  expect(localStorage.getItem(key)).toBeNull();
});
