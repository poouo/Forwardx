import { announcementsRouter } from "../routers/announcements";

export const routes = {
  announcements: announcementsRouter,
};
export { runScheduledAnnouncementPublishing as runScheduled } from "../announcementPublishing";
