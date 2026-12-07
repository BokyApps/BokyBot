import { createStore, type HubClient, initialState } from "@bokybot/client";
import { fixtures } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { ProjectsPanel } from "../../src/projects/ProjectsPanel.tsx";
import type { Screen } from "./harness.tsx";

const noop = () => {};

function projectsClient(): HubClient {
  const store = createStore({
    ...initialState,
    lastSeq: 42,
    hubSettings: {
      features: {
        sharing: false,
        routines: false,
        projects: true,
        devices: false,
      },
      runtimeSandbox: true,
    },
    devices: { [fixtures.vm.id]: fixtures.vm },
    projects: { [fixtures.project.id]: fixtures.project },
    tasks: {
      [fixtures.taskRoot.id]: fixtures.taskRoot,
      [fixtures.task.id]: fixtures.task,
    },
    taskComments: { [fixtures.taskComment.id]: fixtures.taskComment },
  });
  return {
    store,
    connection: {
      state: "live",
      attempt: 0,
      retryAt: undefined,
      error: undefined,
      user: fixtures.owner,
      headSeq: 42,
    },
    subscribeConnection: () => () => {},
    connect: () => Promise.resolve(),
    close: () => Promise.resolve(),
    url: "wss://hub.example.com/ws/client",
    projectList: () => Promise.resolve({ projects: [fixtures.project] }),
    projectGet: () =>
      Promise.resolve({
        project: fixtures.project,
        tasks: [fixtures.taskRoot, fixtures.task],
      }),
    taskGet: () =>
      Promise.resolve({
        task: fixtures.task,
        blockers: [fixtures.taskRoot],
        subtasks: [],
        comments: [fixtures.taskComment],
      }),
    botList: () => Promise.resolve({ bots: [fixtures.boss] }),
  } as unknown as HubClient;
}

export const projectScreens: readonly Screen[] = [
  {
    name: "projects",
    tab: "projects",
    render: () =>
      renderToStaticMarkup(
        <div className="min-h-dvh bg-bg text-fg">
          <ProjectsPanel
            projects={[fixtures.project]}
            selectedProjectId={fixtures.project.id}
            onSelectProject={noop}
            tasks={[fixtures.taskRoot, fixtures.task]}
            selectedTaskId={fixtures.task.id}
            onSelectTask={noop}
            comments={[fixtures.taskComment]}
            bots={[fixtures.boss]}
          />
        </div>,
      ),
  },
  {
    name: "projects-empty",
    tab: "projects",
    render: () =>
      renderToStaticMarkup(
        <div className="min-h-dvh bg-bg text-fg">
          <ProjectsPanel
            projects={[]}
            onSelectProject={noop}
            tasks={[]}
            onSelectTask={noop}
            comments={[]}
            bots={[fixtures.boss]}
          />
        </div>,
      ),
  },
  {
    name: "projects-tab",
    tab: "projects",
    render: () =>
      renderToStaticMarkup(
        <App client={projectsClient()} initialTab="projects" />,
      ),
  },
];
