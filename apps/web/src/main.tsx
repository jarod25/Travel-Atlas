import React, { Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { OwnerAccess } from './OwnerAccess';
import { EditorWorkspace } from './lazy-editor';
import { demoMode } from './deployment-mode';
import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import './styles.css';

const container = document.getElementById('root');

if (!container) {
  throw new Error('Missing root element');
}

// A reload always starts a new isolated demonstration workspace.
if (demoMode) window.history.replaceState(null, '', '/explore');

createRoot(container).render(
  <React.StrictMode>
    <Suspense fallback={<p role="status">Loading workspace…</p>}>
      {demoMode ? (
        <>
          <p role="status">
            Interactive demo — synthetic records, temporary edits, no server storage. Reload to
            reset. External basemap requests still occur; do not enter personal travel details.
            Advanced routing, imports, archives and hierarchy operations are unavailable.
          </p>
          <EditorWorkspace />
        </>
      ) : (
        <OwnerAccess />
      )}
    </Suspense>
  </React.StrictMode>,
);
