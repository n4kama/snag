import { resizeForTeams } from './gif-resize.js';

self.onmessage = ({ data }) => {
  try {
    const result = resizeForTeams(data);
    postMessage({ bytes: result }, [result.buffer]);
  } catch (error) {
    postMessage({ error: error.message });
  }
};
