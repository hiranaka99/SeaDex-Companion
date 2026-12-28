import { Button } from '../ui/button'
import { Spinner } from '../ui/spinner'
import { Field } from '../ui/field'
import { useState } from 'react'
import * as api from '../../api'
import Icon from '../Icons'
import { useToast } from '../Toast'
import { subheading } from './parts'
import { errorMessage } from '../../../../shared/errors.js'

const EMPTY = { currentPassword: '', newPassword: '', confirmPassword: '' }

export default function ChangePasswordForm({ username }: { username: string }) {
  const [account, setAccount] = useState(EMPTY)
  const [savingAccount, setSavingAccount] = useState(false)
  const toast = useToast()

  const saveAccount = async () => {
    if (savingAccount) return
    if (!account.currentPassword) {
      toast.show('Enter your current password', 'error')
      return
    }
    if (account.newPassword && account.newPassword.length < 10) {
      toast.show('The new password must contain at least 10 characters', 'error')
      return
    }
    if (account.newPassword !== account.confirmPassword) {
      toast.show('The new passwords do not match', 'error')
      return
    }
    setSavingAccount(true)
    try {
      await api.updateAccount(username, account.currentPassword, account.newPassword)
      setAccount(EMPTY)
      toast.show('Administrator account updated; other sessions were signed out', 'success')
    } catch (error) {
      toast.show('Could not update account: ' + errorMessage(error), 'error')
    } finally {
      setSavingAccount(false)
    }
  }

  return (
    <div className="border-t border-line pt-6">
      <h3 className={subheading}>Change password</h3>
      <p className="mt-1 mb-4 text-xs text-muted">
        Changing the password signs out other sessions and updates the credentials used by Sonarr and Radarr webhooks.
      </p>
      <div
        className="grid grid-cols-3 gap-4 max-[900px]:grid-cols-1"
        // These fields sit inside the settings form, which Enter would submit instead.
        onKeyDown={event => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          void saveAccount()
        }}
      >
        <Field
          label="Current password"
          type="password"
          value={account.currentPassword}
          autoComplete="current-password"
          onChange={event => setAccount(current => ({ ...current, currentPassword: event.target.value }))}
        />
        <Field
          label="New password"
          type="password"
          value={account.newPassword}
          autoComplete="new-password"
          placeholder="At least 10 characters"
          onChange={event => setAccount(current => ({ ...current, newPassword: event.target.value }))}
        />
        <Field
          label="Confirm new password"
          type="password"
          value={account.confirmPassword}
          autoComplete="new-password"
          onChange={event => setAccount(current => ({ ...current, confirmPassword: event.target.value }))}
        />
      </div>
      <div className="mt-4 flex justify-end">
        <Button
          variant="outline"
          onClick={() => void saveAccount()}
          disabled={savingAccount || !account.currentPassword || !account.newPassword || !account.confirmPassword}
        >
          {savingAccount ? <Spinner /> : <Icon name="check" size={16} />}{' '}
          {savingAccount ? 'Changing password…' : 'Change password'}
        </Button>
      </div>
    </div>
  )
}
