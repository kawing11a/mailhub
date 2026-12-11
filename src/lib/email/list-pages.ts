export function flattenEmailPages<Email extends { id: string }>(pages?: { emails: Email[] }[]): Email[] {
  const emailsById = new Map<string, Email>();
  for (const page of pages ?? []) {
    for (const email of page.emails) {
      if (!emailsById.has(email.id)) emailsById.set(email.id, email);
    }
  }
  return Array.from(emailsById.values());
}
