import React from 'react';
import { createRoot } from 'react-dom/client';
import { PublicAtlas } from './PublicAtlas';
import './styles.css';
import './public.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing root element');

createRoot(container).render(
  <React.StrictMode>
    <PublicAtlas />
  </React.StrictMode>,
);
