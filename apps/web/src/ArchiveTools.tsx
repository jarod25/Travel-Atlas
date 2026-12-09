import { demoMode } from './deployment-mode';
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
    setError('');
    setManifest(null);
    const anchor = document.createElement('a');
    anchor.href = '/api/v1/archives/native';
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.click();
    setMessage('Download requested. Keep the downloaded file in a private location.');
  }

  function verify(file: File) {
    void run(async () => {
      if (file.size > 64 * 1024 * 1024) throw new Error('Archive exceeds the 64 MiB limit');
      setManifest(await atlasApi.verifyArchiveFile(file));
    });
  }

  if (demoMode)
    return <p className="muted">Native backups are unavailable in this temporary demo.</p>;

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
