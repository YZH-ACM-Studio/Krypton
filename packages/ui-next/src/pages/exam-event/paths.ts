import { domainPath } from '@/lib/domain-path';

export function examEventPath(eventId: string): string {
  return domainPath(`/admin/exam-infrastructure/events/${eventId}`);
}

export function examClassroomPath(classroomId: string): string {
  return domainPath(`/admin/exam-infrastructure/classrooms/${classroomId}`);
}
