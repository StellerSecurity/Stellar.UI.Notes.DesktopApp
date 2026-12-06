import { AfterViewInit, Component, ElementRef, OnInit, OnDestroy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule, ModalController } from '@ionic/angular';
import { TranslateModule } from '@ngx-translate/core';
import { AuthService } from '../../services/auth.service';
import { DataService } from '../../services/data.service';
import { SecureStorageService } from '../../services/secure-storage.service';

@Component({
  standalone: true, selector: 'app-delete-account',
  imports: [CommonModule, FormsModule, IonicModule, TranslateModule],
  templateUrl: './delete-account.component.html', styleUrls: ['./delete-account.component.scss'],
})
export class DeleteAccountComponent implements OnInit, AfterViewInit, OnDestroy {
  password = '';
  acknowledged = false;
  confirming = false;
  isSaving = false;
  deleted = false;
  errorKey = '';
  email = '';
  private accountId = '';

  constructor(private auth: AuthService, private data: DataService,
    private secure: SecureStorageService, public modal: ModalController, private element: ElementRef<HTMLElement>) {}

  async ngOnInit(): Promise<void> {
    try {
      const owner = JSON.parse(await this.secure.getItem('ssUser') || 'null');
      this.accountId = owner?.id == null ? '' : String(owner.id);
      this.email = owner?.email || '';
    } catch { this.errorKey = 'unableToDeleteAccount'; }
  }
  ngAfterViewInit(): void {
    const overlay = this.element.nativeElement.closest('ion-modal') as HTMLIonModalElement | null;
    if (overlay) overlay.canDismiss = async () => !this.isSaving;
  }
  ngOnDestroy(): void { this.password = ''; }
  review(): void {
    if (!this.isSaving && this.password && this.acknowledged && this.accountId) this.confirming = true;
  }
  private reload(): void { window.location.reload(); }
  cancel(): void { if (!this.isSaving) { this.password = ''; void this.modal.dismiss(); } }
  async remove(): Promise<void> {
    if (this.isSaving || this.deleted || !this.confirming || !this.acknowledged || !this.password || !this.accountId) return;
    this.isSaving = true; this.errorKey = '';
    try {
      await this.auth.deleteAccount(this.password, this.accountId);
      this.deleted = true; this.password = '';
    } catch {
      this.errorKey = 'unableToDeleteAccount'; this.isSaving = false; this.confirming = false;
      return;
    }
    // Do not clear any other account if the active account changed during the request.
    try {
      const owner = JSON.parse(await this.secure.getItem('ssUser') || 'null');
      if (String(owner?.id) === this.accountId) await this.data.clearAppData();
      this.reload();
    } catch {
      this.errorKey = 'uiDeletedAccountRestart'; this.isSaving = false;
    }
  }
}
