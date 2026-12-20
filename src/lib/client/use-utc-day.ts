import { useEffect, useState } from 'react';

const utcDay = () => new Date().toISOString().slice(0, 10);

// Roll over an open tab at midnight without polling the API.
export function useUtcDay() {
  const [day, setDay] = useState(utcDay);
  useEffect(() => {
    const tomorrow = new Date();
    tomorrow.setUTCHours(24, 0, 0, 0);
    const update = () => setDay(utcDay());
    const timer = window.setTimeout(update, tomorrow.getTime() - Date.now() + 100);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [day]);
  return day;
}
