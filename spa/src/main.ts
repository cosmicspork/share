import '@tracon/ui/index.css';
import { connectChrome, connectTheme } from '@tracon/ui';
import { mount } from 'svelte';
import App from './App.svelte';
import { framed } from './lib/mode';
import './style.css';

// Before the first paint: follow the theme of the Tracon interface framing
// this page, or the system when it is opened on the admin host.
connectTheme();
// Framed, learn how much of the frame's bottom Tracon's navigation mark needs
// (--tracon-inset-bottom), so the page can end clear of it on either side.
connectChrome();

const target = document.getElementById('app');
if (!target) throw new Error('Missing share application root');
mount(App, { target });

// Installable on the admin host only. Framed, the page's address changes each
// time it is opened and nothing there can be installed.
if (!framed && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
