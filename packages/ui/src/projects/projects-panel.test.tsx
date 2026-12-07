import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  BotId,
  Project,
  Task,
  TaskComment,
  TaskCommentId,
  TaskId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProjectsPanel } from "./ProjectsPanel.tsx";

withDom();

afterEach(() => {
  rtl.cleanup();
});

const evil = `<img src=x onerror="window.__xss = true">`;

function sampleData() {
  const project: Project = fixtures.project;
  const root: Task = fixtures.taskRoot;
  const child: Task = {
    ...fixtures.task,
    title: "Implement CRUD endpoints",
    status: "blocked",
    priority: "high",
  };
  const comment: TaskComment = fixtures.taskComment;
  return { project, root, child, comment };
}

describe("ProjectsPanel", () => {
  test("renders empty state safely when there are no projects", () => {
    const html = renderToStaticMarkup(
      <ProjectsPanel
        projects={[]}
        tasks={[]}
        comments={[]}
        bots={[fixtures.boss]}
        onSelectProject={() => {}}
        onSelectTask={() => {}}
      />,
    );
    expect(html).toContain("No projects yet.");
  });

  test("renders project tree, blockers, assignee badge, comments, and escapes XSS strings as plain text", () => {
    const { project, root, child, comment } = sampleData();
    const evilProject: Project = { ...project, name: `Bad ${evil}` };
    const evilTask: Task = { ...child, title: `Task ${evil}` };
    const evilComment: TaskComment = { ...comment, body: `Note ${evil}` };

    const html = renderToStaticMarkup(
      <ProjectsPanel
        projects={[evilProject]}
        selectedProjectId={evilProject.id}
        tasks={[root, evilTask]}
        selectedTaskId={evilTask.id}
        comments={[evilComment]}
        bots={[fixtures.boss]}
        onSelectProject={() => {}}
        onSelectTask={() => {}}
      />,
    );

    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
    expect(html).toContain("1 of 2 tasks done");
    expect(html).toContain(fixtures.boss.name);
    expect(html).toContain("0/1 subtasks");
  });

  test("supports creating projects, quick adding tasks, filtering, editing drawer, and adding comments", async () => {
    const { project, root, child, comment } = sampleData();
    const calls: string[] = [];

    function Harness() {
      const [projects, setProjects] = useState<Project[]>([project]);
      const [tasks, setTasks] = useState<Task[]>([root, child]);
      const [comments, setComments] = useState<TaskComment[]>([comment]);
      const [selProject, setSelProject] = useState<string | undefined>(
        project.id,
      );
      const [selTask, setSelTask] = useState<TaskId | undefined>();

      return (
        <ProjectsPanel
          projects={projects}
          selectedProjectId={selProject}
          onSelectProject={setSelProject}
          tasks={tasks}
          selectedTaskId={selTask}
          onSelectTask={setSelTask}
          comments={comments.filter((c) => c.taskId === selTask)}
          bots={[fixtures.boss]}
          onCreateProject={async (input) => {
            calls.push(`createProject:${input.name}`);
            const next: Project = {
              ...project,
              id: "prj_second01" as Project["id"],
              name: input.name,
              createdAt: project.createdAt + 1000,
              updatedAt: project.updatedAt + 1000,
            };
            setProjects((p) => [next, ...p]);
            return next;
          }}
          onCreateTask={async (input) => {
            calls.push(`createTask:${input.title}`);
            const created: Task = {
              ...root,
              id: `tsk_new00${tasks.length + 1}` as TaskId,
              projectId: input.projectId,
              parentTaskId: input.parentTaskId,
              title: input.title,
              status: input.status ?? "todo",
              priority: input.priority ?? "medium",
              assigneeBotId: input.assigneeBotId,
              blockedBy: input.blockedBy ?? [],
              position: tasks.length,
            };
            setTasks((t) => [...t, created]);
          }}
          onUpdateTask={async (patch) => {
            calls.push(`updateTask:${patch.taskId}:${patch.status ?? ""}`);
            setTasks((list) =>
              list.map((t) =>
                t.id === patch.taskId
                  ? {
                      ...t,
                      ...(patch.status !== undefined
                        ? { status: patch.status }
                        : {}),
                      ...(patch.assigneeBotId !== undefined
                        ? { assigneeBotId: patch.assigneeBotId ?? undefined }
                        : {}),
                    }
                  : t,
              ),
            );
          }}
          onDeleteTask={async (id) => {
            calls.push(`deleteTask:${id}`);
            setTasks((list) => list.filter((t) => t.id !== id));
          }}
          onAddComment={async (taskId, body) => {
            calls.push(`addComment:${taskId}:${body}`);
            const c: TaskComment = {
              ...comment,
              id: `tcm_new00${comments.length + 1}` as TaskCommentId,
              taskId,
              body,
              author: { kind: "user" },
            };
            setComments((list) => [...list, c]);
          }}
          onDeleteComment={async (id) => {
            calls.push(`deleteComment:${id}`);
            setComments((list) => list.filter((c) => c.id !== id));
          }}
        />
      );
    }

    const view = rtl.render(<Harness />);
    expect(view.getByRole("heading", { name: "Todoist clone" })).toBeTruthy();

    // Quick add a task
    const quickInput = view.getByPlaceholderText("Quick add a task…");
    rtl.fireEvent.change(quickInput, { target: { value: "Write e2e specs" } });
    rtl.fireEvent.click(view.getByRole("button", { name: "Add task" }));
    await rtl.waitFor(() => {
      expect(view.getByText("Write e2e specs")).toBeTruthy();
    });
    expect(calls).toContain("createTask:Write e2e specs");

    // Search filter narrows list while keeping parent of matching subtask
    const search = view.getByPlaceholderText("Search tasks…");
    rtl.fireEvent.change(search, { target: { value: "CRUD" } });
    expect(view.queryByText("Write e2e specs")).toBeNull();
    expect(view.getByText("Auth middleware")).toBeTruthy();
    expect(view.getByText("Implement CRUD endpoints")).toBeTruthy();
    rtl.fireEvent.change(search, { target: { value: "" } });

    // Select child task -> drawer opens -> assign bot / add comment
    rtl.fireEvent.click(
      view.getByRole("button", { name: "Implement CRUD endpoints" }),
    );
    const commentBox = await view.findByPlaceholderText(
      "Write a comment or handoff note…",
    );
    rtl.fireEvent.change(commentBox, {
      target: { value: "Ready for handoff" },
    });
    rtl.fireEvent.click(view.getByRole("button", { name: "Add comment" }));
    await rtl.waitFor(() => {
      expect(view.getByText("Ready for handoff")).toBeTruthy();
    });
    expect(calls).toContain(`addComment:${child.id}:Ready for handoff`);
    expect((globalThis as { __xss?: boolean }).__xss).toBeUndefined();
  });
});
