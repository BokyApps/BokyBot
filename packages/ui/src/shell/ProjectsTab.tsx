import { RpcError } from "@bokybot/client";
import {
  useConnection,
  useHubClient,
  useHubSelector,
  useProjects,
  useProjectTasks,
  useTaskComments,
} from "@bokybot/client/react";
import type { Bot, TaskId } from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { ProjectsPanel } from "../projects/ProjectsPanel.tsx";
import { SCOPE_CUT_NOTE, useFeature } from "../shared/features.tsx";

export interface ProjectsTabProps {
  selectedId?: string | undefined;
  onSelect?: ((id: string | undefined) => void) | undefined;
}

function errorText(e: unknown): string {
  if (e instanceof RpcError) return e.message;
  if (e instanceof Error && e.message.trim() !== "") return e.message;
  return "Request failed. Please try again.";
}

export function ProjectsTab({ selectedId, onSelect }: ProjectsTabProps) {
  const client = useHubClient();
  const user = useConnection().user;
  const projectsOn = useFeature("projects");
  const projects = useProjects();
  const botsVersion = useHubSelector((s) => s.botsVersion);

  const [localSelectedId, setLocalSelectedId] = useState<string | undefined>(
    selectedId,
  );
  const activeProjectId = selectedId ?? localSelectedId ?? projects[0]?.id;
  const selectProject = (id: string | undefined) => {
    setLocalSelectedId(id);
    onSelect?.(id);
  };

  const [selectedTaskId, setSelectedTaskId] = useState<TaskId>();
  const [bots, setBots] = useState<Bot[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const tasks = useProjectTasks(activeProjectId);
  const comments = useTaskComments(selectedTaskId);

  const isOwner = user?.role === "owner";

  useEffect(() => {
    if (!isOwner || !projectsOn) return;
    let alive = true;
    const loadProjects = async () => {
      try {
        if (typeof client.projectList === "function") {
          await client.projectList();
        }
      } catch (e) {
        if (alive) setError(errorText(e));
      }
    };
    void loadProjects();
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn]);

  useEffect(() => {
    if (!isOwner || !projectsOn || botsVersion < 0) return;
    let alive = true;
    const loadBots = async () => {
      try {
        if (typeof client.botList === "function") {
          const r = await client.botList();
          if (alive) setBots(r.bots);
        }
      } catch (e) {
        if (alive) setError(errorText(e));
      }
    };
    void loadBots();
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn, botsVersion]);

  useEffect(() => {
    if (!isOwner || !projectsOn || !activeProjectId) return;
    let alive = true;
    const loadProject = async () => {
      if (typeof client.projectGet !== "function") return;
      setLoading(true);
      try {
        await client.projectGet(activeProjectId);
        if (alive) setError(undefined);
      } catch (e) {
        if (alive) setError(errorText(e));
      } finally {
        if (alive) setLoading(false);
      }
    };
    void loadProject();
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn, activeProjectId]);

  useEffect(() => {
    if (!isOwner || !projectsOn || !selectedTaskId) return;
    let alive = true;
    const loadTask = async () => {
      if (typeof client.taskGet !== "function") return;
      try {
        await client.taskGet(selectedTaskId);
      } catch (e) {
        if (alive) setError(errorText(e));
      }
    };
    void loadTask();
    return () => {
      alive = false;
    };
  }, [client, isOwner, projectsOn, selectedTaskId]);

  if (!isOwner) {
    return (
      <section aria-label="Projects" className="mx-auto max-w-xl p-6">
        <h1 className="text-lg font-semibold text-fg">Projects</h1>
        <p className="mt-2 text-sm text-muted">
          Projects are available to the Hub owner.
        </p>
      </section>
    );
  }

  if (!projectsOn) {
    return (
      <section aria-label="Projects" className="mx-auto max-w-xl p-6">
        <h1 className="text-lg font-semibold text-fg">Projects</h1>
        <p className="mt-2 text-sm text-muted">
          Projects are {SCOPE_CUT_NOTE}.
        </p>
      </section>
    );
  }

  return (
    <ProjectsPanel
      projects={projects}
      selectedProjectId={activeProjectId}
      onSelectProject={(id) => {
        selectProject(id);
        setSelectedTaskId(undefined);
      }}
      tasks={tasks}
      selectedTaskId={selectedTaskId}
      onSelectTask={setSelectedTaskId}
      comments={comments}
      bots={bots}
      loading={loading}
      error={error}
      onCreateProject={async (input) => {
        const { project } = await client.projectCreate(input);
        return project;
      }}
      onUpdateProject={async (input) => {
        await client.projectUpdate(input);
      }}
      onDeleteProject={async (projectId) => {
        await client.projectDelete(projectId);
        if (activeProjectId === projectId) selectProject(undefined);
      }}
      onCreateTask={async (input) => {
        await client.taskCreate(input);
      }}
      onUpdateTask={async (input) => {
        await client.taskUpdate(input);
      }}
      onDeleteTask={async (taskId) => {
        await client.taskDelete(taskId);
      }}
      onAddComment={async (taskId, body) => {
        await client.taskCommentAdd({ taskId, body });
      }}
      onDeleteComment={async (commentId) => {
        await client.taskCommentDelete(commentId);
      }}
    />
  );
}
