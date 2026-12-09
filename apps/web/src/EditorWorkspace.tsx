import { MantineProvider } from '@mantine/core';
import { ModalsProvider } from '@mantine/modals';
import { Notifications } from '@mantine/notifications';
import { App } from './App';

export default function EditorWorkspace({ basePath = '' }: { basePath?: string }) {
  return (
    <MantineProvider defaultColorScheme="light">
      <ModalsProvider>
        <Notifications position="top-right" autoClose={8000} />
        <App basePath={basePath} />
      </ModalsProvider>
    </MantineProvider>
  );
}
