'use client';

import { type FormEvent, useState } from 'react';
import { api } from '@/lib/client/api';
import { EMPTY_STATES, focusFirstInvalid } from '@/lib/client/guide';
import { useAction } from '@/lib/client/hooks';
import { E164, formatPhone, normalizePhone } from '@/lib/client/phone';
import type { ContactView } from '@/lib/client/types';
import { CONTACT_NAME_MAX, validateContactName } from '@/lib/client/validate';
import { EmptyStep, ErrorNote } from './Feedback';
import { RollButton } from './Roll';
import { TextField } from './TextField';

interface Props {
  contacts: ContactView[];
  defaultCountryCode: string;
  onChanged: () => void;
}

export function ContactsPanel({ contacts, defaultCountryCode, onChanged }: Props) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [errors, setErrors] = useState<{ name?: string; phone?: string }>({});
  const add = useAction();
  const remove = useAction();
  const [removing, setRemoving] = useState<string | null>(null);

  const normalized = phone.trim() === '' ? '' : normalizePhone(phone, defaultCountryCode);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const found: { name?: string; phone?: string } = {};
    const nameProblem = validateContactName(name);
    if (nameProblem) found.name = nameProblem;
    if (!E164.test(normalized)) found.phone = `Enter a full phone number. Numbers without a + start with ${defaultCountryCode}.`;
    setErrors(found);
    if (found.name || found.phone) return focusFirstInvalid(form);
    const result = await add.run(() => api('/api/tenant/contacts', { method: 'POST', body: { name: name.trim(), phone: normalized } }));
    if (result.ok) {
      setName('');
      setPhone('');
      onChanged();
    }
  };

  const removeContact = async (contact: ContactView) => {
    setRemoving(contact.id);
    const result = await remove.run(() => api(`/api/tenant/contacts/${encodeURIComponent(contact.id)}`, { method: 'DELETE' }));
    setRemoving(null);
    if (result.ok) onChanged();
  };

  return (
    <div className="stack">
      <h2 id="contacts-title">Contacts</h2>
      <form className="form wide" noValidate onSubmit={submit} aria-label="Add a contact" aria-busy={add.pending}>
        <TextField label="Name" value={name} onChange={setName} error={errors.name} autoComplete="off" maxLength={CONTACT_NAME_MAX} />
        <TextField
          label="Phone number"
          type="tel"
          inputMode="tel"
          autoComplete="off"
          value={phone}
          onChange={setPhone}
          error={errors.phone}
          hint={normalized ? `Will be saved as ${formatPhone(normalized)}` : `Numbers without a + start with ${defaultCountryCode}.`}
        />
        <ErrorNote error={add.error} />
        <div>
          <RollButton type="submit" className="btn-ghost" text="Add contact" disabled={add.pending} />
        </div>
      </form>

      <ErrorNote error={remove.error} />
      {contacts.length === 0 ? (
        <EmptyStep state={EMPTY_STATES.contacts} />
      ) : (
        <ul className="list" aria-labelledby="contacts-title">
          {contacts.map((contact) => (
            <li key={contact.id} className="contact-row">
              <div>
                <strong>{contact.name}</strong>
                <span className="muted">{formatPhone(contact.phone)}</span>
              </div>
              <button type="button" className="btn btn-ghost btn-danger btn-sm" disabled={remove.pending} aria-busy={removing === contact.id} aria-label={`Remove ${contact.name}`} onClick={() => void removeContact(contact)}>
                {removing === contact.id ? 'Removing' : 'Remove'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
