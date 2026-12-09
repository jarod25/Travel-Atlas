import { useState } from 'react';
import { Modal } from '@mantine/core';
import { atlasApi } from './api';
import type { ArchiveManifest } from './api';

export function ArchiveTools() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [manifest, setManifest] = useState<ArchiveManifest | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    setManifest(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Archive operation failed');
    } finally {
      setBusy(false);
    }
  }

  function download() {
    void run(async () => {
      const archive = await atlasApi.exportArchive();
      const blob = new Blob([JSON.stringify(archive)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download =
        'travel-atlas-' + new Date().toISOString().slice(0, 10) + '.atlas-backup.json';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage('Archive generated. Keep the downloaded file in a private location.');
    });
  }

  function verify(file: File) {
    void run(async () => {
      if (file.size > 64 * 1024 * 1024) throw new Error('Archive exceeds the 64 MiB limit');
      const document: unknown = JSON.parse(await file.text());
      setManifest(await atlasApi.verifyArchive(document));
    });
  }

  return (
    <div className="geojson-actions">
      <button
        onClick={() => {
          setError('');
          setMessage('');
          setManifest(null);
          setOpen(true);
        }}
      >
        Native backup
      </button>
      <Modal
        opened={open}
        onClose={() => {
          if (!busy) setOpen(false);
        }}
        closeOnClickOutside={!busy}
        closeOnEscape={!busy}
        withCloseButton={!busy}
        title="Native backup and verification"
        size="lg"
      >
        <div className="geojson-wizard">
          <p>
            A native archive includes all travel records, even archived and unlocated ones,
            regardless of the current map filters. It includes history, confidence and sources.
          </p>
          <p>
            Archives are private and unencrypted. Store them outside Git. Local settings and file
            bytes are not included; export refuses media records until file packaging is supported.
          </p>
          <button disabled={busy} onClick={download}>
            Download native archive
          </button>
          <h3>Verify an archive</h3>
          <p>
            Check the format and checksums using the local API. Verification does not restore
            records or prove that all database relationships are valid.
          </p>
          <input
            aria-label="Native archive file"
            type="file"
            accept=".json,application/json"
            disabled={busy}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) verify(file);
            }}
          />
          {manifest && (
            <div role="status">
              <strong>Archive integrity verified</strong>
              <p>
                Version {manifest.version} · {manifest.totalRows} records · {manifest.createdAt}
              </p>
              <ul>
                {manifest.tables.map((table) => (
                  <li key={table.name}>
                    {table.name}: {table.rows}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <h3>Restore safely</h3>
          <p>
            No restore into the open workspace is available. Use the documented archive:restore
            command with a separate, migrated and empty atlas_restore_* database.
          </p>
          {busy && <p role="status">Working on archive…</p>}
          {message && <p role="status">{message}</p>}
          {error && <p role="alert">{error}</p>}
        </div>
      </Modal>
    </div>
  );
}
