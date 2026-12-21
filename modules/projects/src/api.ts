import { moduleClient } from '@kaizen/module-sdk/client';
import type server from './server';

export const projectsApi = moduleClient<typeof server>('projects');
