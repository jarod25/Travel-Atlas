import { lazy } from 'react';

// The anonymous public map and login never need the editing workspace.
export const EditorWorkspace = lazy(() => import('./EditorWorkspace'));
