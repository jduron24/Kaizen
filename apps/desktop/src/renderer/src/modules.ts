import type { ClientModule } from '@kaizen/module-sdk/client';
import today from '@kaizen/today/client';
import projects from '@kaizen/projects/client';
import notes from '@kaizen/notes/client';
import changes from '@kaizen/changes/client';
import llm from '@kaizen/llm-hub/client';
import agents from '@kaizen/agents/client';
import terminal from '@kaizen/terminal/client';
import database from '@kaizen/database/client';
import notifications from '@kaizen/notifications/client';
import settings from './builtins/settings';

/**
 * Every client module loaded into the shell. Adding a module = adding it here
 * (and its server half to src/main). Nav, routes, widgets and ⌘K pick it up automatically.
 */
export const clientModules: ClientModule[] = [today, projects, changes, notes, agents, llm, terminal, database, notifications, settings];
