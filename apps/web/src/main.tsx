import React from 'react';
import { createRoot } from 'react-dom/client';
import { OwnerAccess } from './OwnerAccess';
import { App } from './App';
import { demoMode } from './deployment-mode';
import { MantineProvider } from '@mantine/core';
import { ModalsProvider } from '@mantine/modals';
import { Notifications } from '@mantine/notifications';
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
    <MantineProvider defaultColorScheme="light">
      <ModalsProvider>
        <Notifications position="top-right" autoClose={8000} />
        {demoMode ? (
          <>
            <p role="status">
              Interactive demo — synthetic records, temporary edits, no server storage. Reload to
              reset. External basemap requests still occur; do not enter personal travel details.
              Advanced routing, imports, archives and hierarchy operations are unavailable.
            </p>
            <App />
          </>
        ) : (
          <OwnerAccess />
        )}
      </ModalsProvider>
    </MantineProvider>
  </React.StrictMode>,
);
