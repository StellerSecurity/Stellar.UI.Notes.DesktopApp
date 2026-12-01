import { translateText as t, formatAppDate } from '../i18n';
import { unwrapLocalAppKey } from '../utils/local-app-key';
import { RemoteDownloadSyncService } from '../services/remote-download-sync.service';
import { SyncWorkerService } from '../services/sync-worker.service';
import { nextNoteVersion, nextLocalRevision } from '../utils/note-version';
import { Component, ViewChild, OnDestroy, AfterViewInit, HostListener } from '@angular/core';
import { ActivatedRoute, ParamMap } from '@angular/router';
import {
  AlertController,
  IonInput,
  IonModal,
  ModalController,
  NavController,
  ToastController,
} from '@ionic/angular';

import { Subscription } from 'rxjs';
import { CryptoService } from '../services/crypto.service';
import { NotesService } from '../services/notes.service';
import { TranslatorService } from '../services/translator.service';
import { Secret } from '../models/Secret';
import { sha512 } from 'js-sha512';
import { ShareSecretModalComponent } from '../share-secret-modal/share-secret-modal.component';
import { RichTextEditorComponent } from './rich-text-editor/rich-text-editor.component';
import { NotesApiV1Service } from '../services/notes-api-v1.service';
// import { SecureStorageService } from '../services/secure-storage.service';
import { DataService } from '../services/data.service';
import { NoteLockedModalComponent } from '../note-locked-modal/note-locked-modal.component';
import { DeleteNoteModalComponent } from '../delete-note-modal/delete-note-modal.component';
import { NoteV1 } from "../models/NoteV1";
import { Folder } from "../models/Folder";
import { AuthService } from "../services/auth.service";

import { SecureStorageService } from '../services/secure-storage.service';

// ✅ keep CommonJS requires (no ES imports)
declare var require: any;
import { uuidv4 } from '../utils/uuid';
const CryptoJS = require('crypto-js');

@Component({ standalone: false,
  selector: 'app-add-note',
  templateUrl: './add-note.page.html',
  styleUrls: ['./add-note.page.scss'],
})
export class AddNotePage implements AfterViewInit, OnDestroy {
  @ViewChild(IonModal) modal!: IonModal;
  @ViewChild('titleInput', { static: false }) titleInputRef!: IonInput;
  @ViewChild('richTextEditorComponentRef') richTextEditorComponent!: RichTextEditorComponent;

  public lockError = '';
  private unlockPromptOpen = false;
  public get isNewNote(): boolean { return this.newlyCreatedNote; }
  public get bodyFocusRequested(): boolean { return this.notesService.editorFocusNoteId === this.notes_id; }
  public bodyFocusHandled(): void { if (this.bodyFocusRequested) this.notesService.editorFocusNoteId = null; }
  public get modifiedAt(): number | null { return this.currentNote?.last_modified || null; }
  public notes_password_input = '';
  public note_locked = false;
  public notes_password_stored = '';
  public notes_password_confirm = '';
  public passwordStrengthHelperText = '';
  public showPassword = false;
  public confirmShowPassword = false;
  public strongPass = false;
  public upperLower = false;
  public specialChar = false;
  public passwordStrength = 0;
  public note_text = '';
  public note_title = '';
  public allTranslations: any;
  public isEditingTitle = false;
  public folders: Folder[] = [];
  public actionsPopoverOpen = false;
  public actionsPopoverEvent: any = null;

  public notes_id: string | null = null;
  private notes: NoteV1[] = [];
  private currentNote: NoteV1 | null = null;

  private saveTimeout: any = null;
  private liveNoteTimer?: number;
  private typing = false;
  private typingTimeout: any;
  private isPaused = false;
  private stopSyncing = false;
  private newlyCreatedNote = false;

  private fetchLiveNoteBound = () => {};
  private routeSub?: Subscription;
  private syncSub?: Subscription;
  private viewActive = true;
  private titleFocusTimer?: ReturnType<typeof setTimeout>;
  private readonly onVisibilityChange = () => {
    if (document.hidden) this.relockProtectedNote();
  };

  private relockProtectedNote(): void {
    if (!this.currentNote?.protected) return;
    this.note_locked = true;
    this.note_text = '';
    this.note_title = '';
    this.notes_password_stored = '';
    this.notes_password_input = '';
    this.notes_password_confirm = '';
    this.notesService.notesPasswordStored = null;
    this.notesService.isNoteTemporaryDescripted = false;
  }

  // 🔐 Master key held in RAM (derived from EAK)
  private mkRaw: Uint8Array | null = null;

  private normalizeFolderId(folderId: any): string | null {
    return typeof folderId === 'string' && folderId.trim().length > 0 ? folderId.trim() : null;
  }

  private findFolderByName(name: string): Folder | undefined {
    const normalizedName = (name ?? '').trim().toLowerCase();
    if (!normalizedName) {
      return undefined;
    }

    return this.folders.find((folder) => !folder?.deleted && (folder.name ?? '').trim().toLowerCase() === normalizedName);
  }

  private getStoredFolders(): Folder[] {
    try {
      const rawFolders = this.notesService.getFolders();
      const decodedFolders = this.notesService.appHasPasswordChallenge()
        ? this.cryptoService.decrypt(rawFolders, this.notesService.getNotesAppPassword())
        : rawFolders;
      const parsedFolders = decodedFolders ? JSON.parse(decodedFolders) : [];

      if (!Array.isArray(parsedFolders)) {
        return [];
      }

      return parsedFolders
        .map((folder: any) => ({
          id: this.normalizeFolderId(folder?.id) ?? uuidv4(),
          name: (folder?.name ?? '').trim(),
          last_modified: Number(folder?.last_modified ?? Date.now()),
          deleted: !!folder?.deleted,
        }))
        .filter((folder: Folder) => folder.name.length > 0 || folder.deleted);
    } catch {
      return [];
    }
  }

  private async uploadFoldersState(): Promise<void> {
    if (!this.authService.isLoggedIn) {
      return;
    }

    await this.notesApiV1Service.upload(0, [], undefined, this.getStoredFolders());
  }

  private resolveFolderIdByName(name: string): string | null {
    return this.findFolderByName(name)?.id ?? null;
  }

  private readonly conflictResolved = (event: Event) => {
    if ((event as CustomEvent).detail?.ids?.includes(this.notes_id)) void this.navController.navigateRoot('/');
  };
  private readonly realtimeHint = () => { void this.fetchLiveNote().catch(() => {}); };

  constructor(
    private cryptoService: CryptoService,
    public activatedRoute: ActivatedRoute,
    private navController: NavController,
    private notesService: NotesService,
    private secureStorageService: SecureStorageService,
    private toastController: ToastController,
    private modalCtrl: ModalController,
    private dataService: DataService,
    private alertCtrl: AlertController,
    private notesApiV1Service: NotesApiV1Service,
    private translatorService: TranslatorService,
    private authService: AuthService,
    private syncWorker: SyncWorkerService,
    private remoteDownloadSync: RemoteDownloadSyncService
  ) {
    window.addEventListener('stellar:notes-changed', this.realtimeHint);
    window.addEventListener('stellar:note-conflict-resolved', this.conflictResolved);
    this.syncSub = this.remoteDownloadSync.syncApplied$.subscribe(() => this.refreshSyncedNote());
    this.routeSub = this.activatedRoute.paramMap.subscribe(async (params: ParamMap) => {
      if (this.notesService.shouldAskForPassword()) {
        this.note_locked = true;
        await this.navController.navigateRoot('/home');
        return;
      }
      const stored = this.notesService.getNotes();
      const decrypted = this.notesService.appHasPasswordChallenge()
        ? this.cryptoService.decrypt(stored, this.notesService.getNotesAppPassword()) : stored;
      let parsedNotes: NoteV1[];
      try {
        parsedNotes = JSON.parse(decrypted || '[]');
        if (!Array.isArray(parsedNotes)) throw new Error('Invalid notes storage');
      } catch {
        this.note_locked = true;
        const toast = await this.toastController.create({message: t('uiSavedNotesCouldNotBeReadPleaseUnlock'), duration: 5000, color: 'danger'});
        await toast.present();
        return;
      }
      this.notes = (parsedNotes ?? []).map((note: any) => ({
        ...note,
        favorite: !!note?.favorite,
        pinned: !!note?.pinned,
        folder: (note?.folder ?? '').trim(),
        folder_id: this.normalizeFolderId((note as any)?.folder_id),
      }));
      this.loadFolders();

      this.notes_id = params.get('id');
      if (this.notes_id === null) {
        // New note
        this.newlyCreatedNote = true;
        this.notes_id = uuidv4();
        const requestedFolder = (this.activatedRoute.snapshot.queryParamMap.get("folder") ?? "").trim();
        if (requestedFolder) {
          this.currentNote = { id: this.notes_id as string, base_version: 0, text: "", title: t('uiUntitledNote'), favorite: false, pinned: false, folder: requestedFolder, folder_id: this.folders.find((folder) => folder.name === requestedFolder)?.id ?? null, last_modified: Date.now(), protected: false, auto_wipe: true };
        }
        this.importDroppedImageNote();
        return;
      }

      this.currentNote = this.notesService.findNoteById(this.notes_id, this.notes) as NoteV1 | null;
      this.notesService.currentNote = this.currentNote;

      if (!this.currentNote) {
        this.note_locked = true;
        await this.navController.navigateRoot('/home');
        const toast = await this.toastController.create({message: t('uiThisNoteIsNoLongerAvailableOnThis'), duration: 3500});
        await toast.present();
        return;
      }

      if (this.currentNote.protected) {
        this.note_locked = true;
        this.askforNotePassword().then(() => {});
      }

      this.currentNote.favorite = !!this.currentNote.favorite;
      this.currentNote.pinned = !!this.currentNote.pinned;
      this.currentNote.folder = (this.currentNote.folder ?? "").trim();
      this.currentNote.folder_id = this.currentNote.folder_id ?? null;
      this.note_text = this.currentNote.text ?? '';
      this.note_title = this.currentNote.title !== undefined ? this.currentNote.title : t('uiUntitledNote');

      await this.ensureMkLoaded();
      this.startLiveNotePolling();
      if (!this.note_locked && this.activatedRoute.snapshot.queryParamMap.get('action') === 'lock') {
        this.titleFocusTimer = setTimeout(() => { if (this.viewActive) void this.openLockModal(); }, 0);
      }
    });
  }

  private importDroppedImageNote(): void {
    const draft = this.notesService.pendingImageNote;
    if (!draft) return;
    this.notesService.pendingImageNote = null;
    this.note_text = draft.html;
    this.save(null, true);
  }

  ngOnDestroy(): void {
    window.removeEventListener('stellar:notes-changed', this.realtimeHint);
    window.removeEventListener('stellar:note-conflict-resolved', this.conflictResolved);
    this.viewActive = false;
    clearTimeout(this.titleFocusTimer);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.relockProtectedNote();
    this.routeSub?.unsubscribe();
    this.syncSub?.unsubscribe();
    clearTimeout(this.typingTimeout);
    this.stopLiveNotePolling();
  }

  ngAfterViewInit(): void {
    setTimeout(() => {
      this.allTranslations = this.translatorService.allTranslations;
    }, 300)
  }

  ionViewDidEnter() {
    this.viewActive = true;
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    this.richTextEditorComponent?.onEnter();
    this.passwordStrengthHelperText = this.allTranslations?.passwordAtLeastLength ?? '';
    if (this.note_text.length === 0) {
      setTimeout(() => this.placeCursorAtEnd(), 100);
    }
  }

  // Small helper: base64 -> Uint8Array
  private b64ToBytes(b64: string): Uint8Array {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  private async ensureMkLoaded(): Promise<boolean> {
    if (this.mkRaw) {
      return true;
    }

    try {
      if (!this.notesService.appHasPasswordChallenge()) {
        const eakB64 = await this.secureStorageService.getItem('ssEakB64');
        if (eakB64) {
          this.mkRaw = this.b64ToBytes(eakB64);
          return true;
        }
      } else {
        const enc = await this.secureStorageService.getItem('ssEakB64_Encrypted');
        const appPass = this.notesService.getNotesAppPassword();
        if (enc && appPass) {
          const decrypted = await unwrapLocalAppKey(enc, appPass, (v,p) => this.cryptoService.decrypt(v,p));
          if (decrypted) {
            this.mkRaw = this.b64ToBytes(decrypted);
            return true;
          }
        }
      }
    } catch (e) {
      console.error('Failed to load MK from storage in AddNotePage:', e);
    }

    return false;
  }

  async ionViewWillEnter(): Promise<void> {
    window.addEventListener('stellar:notes-changed', this.realtimeHint);
    window.addEventListener('stellar:note-conflict-resolved', this.conflictResolved);
    this.allTranslations = this.translatorService.allTranslations;
    await this.ensureMkLoaded();
  }

  ionViewWillLeave() {
    window.removeEventListener('stellar:notes-changed', this.realtimeHint);
    window.removeEventListener('stellar:note-conflict-resolved', this.conflictResolved);
    this.viewActive = false;
    clearTimeout(this.titleFocusTimer);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.relockProtectedNote();
    this.stopLiveNotePolling();
    if (this.richTextEditorComponent?.onLeave) {
      this.richTextEditorComponent.onLeave();
    }
  }



  private applyLiveNoteToUi(note: any, displayText = note.text, displayTitle = note.title, updateEditor = true): void {
    const noteId = this.notes_id as string;
    if (!this.currentNote) return;

    this.currentNote.text = note.text;
    this.currentNote.favorite = !!note.favorite;
    this.currentNote.pinned = !!note.pinned;
    this.currentNote.last_modified = note.last_modified;
    this.currentNote.base_version = note.base_version;
    this.currentNote.local_revision_id = note.local_revision_id;
    this.currentNote.local_revision_parents = note.local_revision_parents ?? [];
    this.currentNote.title = note.title;
    this.currentNote.folder = (note.folder ?? '').trim();
    this.currentNote.folder_id = this.normalizeFolderId((note as any).folder_id);
    this.currentNote.auto_wipe = note.auto_wipe ?? this.currentNote.auto_wipe;

    if (updateEditor) {
      this.note_title = displayTitle;
      this.note_text = displayText;
    }

    for (let i = 0; i < this.notes.length; i++) {
      if (this.notes[i].id === noteId) {
        this.notes[i] = {
          ...this.notes[i],
          ...note,
          favorite: !!note.favorite,
          pinned: !!note.pinned,
          folder: (note.folder ?? '').trim(),
          folder_id: this.normalizeFolderId((note as any).folder_id),
        };
        break;
      }
    }

    this.notesService.reconcileServerConfirmation(note);

    if (updateEditor) this.richTextEditorComponent?.setExternalContent?.(displayText);
  }

  public onEditorFocusChange(focused: boolean): void {
    if (!focused) this.refreshSyncedNote();
  }

  private placeCursorAtEnd() {
    this.richTextEditorComponent?.focusEmptyEditor();
  }


  public openActionsPopover(event: Event): void {
    this.actionsPopoverEvent = event;
    this.actionsPopoverOpen = true;
  }

  public closeActionsPopover(): void {
    this.actionsPopoverOpen = false;
    this.actionsPopoverEvent = null;
  }

  public async handlePopoverAction(action: string): Promise<void> {
    this.closeActionsPopover();

    switch (action) {
      case 'pin':
        await this.togglePinned();
        break;
      case 'favorite':
        await this.toggleFavorite();
        break;
      case 'folder':
        await this.selectFolder();
        break;
      case 'lock':
        await this.openLockModal();
        break;
      case 'share':
        await this.shareStellarSecret();
        break;
      case 'delete':
        await this.deleteNote();
        break;
    }
  }

  public async shareStellarSecret() {
    if (this.note_locked) return;
    if (this.richTextEditorComponent?.onLeave) {
      this.richTextEditorComponent.onLeave();
    }

    const addSecretModal = new Secret();
    const secret_id = uuidv4();

    addSecretModal.expires_at = '0';
    addSecretModal.id = sha512(secret_id);

    let secretMessage = this.note_text.replace(/<br ?\/?>/g, '\n');
    const doc = new DOMParser().parseFromString(secretMessage, 'text/html');
    secretMessage = doc.body?.textContent?.trim() || '';

    addSecretModal.message = CryptoJS.AES.encrypt(secretMessage, secret_id).toString();

    const modal = await this.modalCtrl.create({
      component: ShareSecretModalComponent,
      componentProps: { addSecretModal, secret_id },
      cssClass: 'secret-modal',
    });
    void modal.onDidDismiss().then(() => {
      if (this.viewActive && !this.note_locked) this.richTextEditorComponent?.onEnter();
    });
    await modal.present();
  }

  enableEditingTitle() {
    this.isEditingTitle = true;
    clearTimeout(this.titleFocusTimer);
    this.titleFocusTimer = setTimeout(async () => {
      const input = await this.titleInputRef?.getInputElement();
      if (this.viewActive && this.isEditingTitle) input?.focus({ preventScroll: true });
    }, 100);
  }

  public noteTitleChange(event: any) {
    const newTitle = event?.detail?.value ?? '';
    this.note_title = newTitle;

    for (let i = 0; i < this.notes.length; i++) {
      if (this.notes[i].id === this.notes_id) {
        this.notes[i].title = this.note_title;
        break;
      }
    }

    this.onSave(newTitle, 'note_title');
  }

  togglePasswordVisibility() {
    this.showPassword = !this.showPassword;
  }
  toggleConfirmPasswordVisibility() {
    this.confirmShowPassword = !this.confirmShowPassword;
  }

  startLiveNotePolling() {
    if (this.liveNoteTimer) {
      clearInterval(this.liveNoteTimer);
    }

    this.stopSyncing = false;
    this.liveNoteTimer = window.setInterval(() => {
      if (this.isPaused || document.hidden || !navigator.onLine) return;
      this.fetchLiveNote();
    }, 10_000);
  }

  pauseLiveSync() {
    this.isPaused = true;
  }

  resumeLiveSync() {
    this.isPaused = false;
    this.fetchLiveNote().then(() => {});
  }

  private stopLiveNotePolling() {
    this.stopSyncing = true;
    if (this.liveNoteTimer) clearInterval(this.liveNoteTimer);
    this.liveNoteTimer = undefined;
    window.removeEventListener('focus', this.fetchLiveNoteBound);
    window.removeEventListener('online', this.fetchLiveNoteBound);
  }

  private async fetchLiveNote(): Promise<void> {
    if (this.stopSyncing || !this.viewActive || this.note_locked || !this.notes_id || !this.authService.isLoggedIn) return;
    // Use the same session-checked, persisted merge as the sidebar and polling fallback.
    await this.remoteDownloadSync.requestImmediateSync('realtime');
    this.refreshSyncedNote();
  }

  private refreshSyncedNote(): void {
    if (!this.viewActive || this.note_locked || !this.currentNote || !this.notes_id ||
        !this.authService.isLoggedIn || this.notesService.shouldAskForPassword()) return;
    // Never acknowledge or replace an outstanding local edit. Its durable outbox
    // continues to use the existing server conflict/version-choice flow.
    if (this.notesService.getPendingMutation(this.notes_id)) return;
    const editing = this.typing || this.isEditingTitle;
    try {
      const raw = this.notesService.getNotes();
      const decoded = this.notesService.appHasPasswordChallenge()
        ? this.cryptoService.decrypt(raw, this.notesService.getNotesAppPassword()) : raw;
      const stored = JSON.parse(decoded || '[]');
      if (!Array.isArray(stored)) return;
      const note = stored.find((item: NoteV1) => item.id === this.notes_id && !item.deleted);
      if (!note || !!note.protected !== !!this.currentNote.protected) {
        if (editing) return;
        this.note_locked = true;
        this.note_text = '';
        this.note_title = '';
        void this.navController.navigateRoot('/home');
        return;
      }
      const storedVersion = Number(note.last_modified);
      const editorVersion = Number(this.currentNote.last_modified);
      if (storedVersion < editorVersion) return;
      if (storedVersion === editorVersion) {
        // Our own upload keeps the edit timestamp but advances its acknowledged
        // base. Carry that confirmation into the editor before the next save,
        // without replacing a draft or accepting a different remote document.
        if (Number(note.base_version) > Number(this.currentNote.base_version ?? 0) &&
            note.text === this.currentNote.text && (note.title ?? '') === (this.currentNote.title ?? '')) {
          this.applyLiveNoteToUi({ ...note }, this.note_text, this.note_title, false);
        }
        return;
      }
      if (editing) {
        // A metadata-only update can advance the server version without
        // replacing an active draft or moving the Quill selection. A changed
        // body/title still follows the existing conflict path on the next save.
        if (note.text === this.currentNote.text && (note.title ?? '') === (this.currentNote.title ?? '')) {
          this.applyLiveNoteToUi({ ...note }, this.note_text, this.note_title, false);
        }
        return;
      }
      if (note.protected) {
        let text = '', title = '';
        try {
          if (this.notes_password_stored) {
            text = this.cryptoService.decrypt(note.text, this.notes_password_stored);
            title = note.title ? this.cryptoService.decrypt(note.title, this.notes_password_stored) : '';
          }
        } catch { /* A changed password requires unlocking again. */ }
        if (!text) {
          this.relockProtectedNote();
          void this.navController.navigateRoot('/home');
          return;
        }
        this.applyLiveNoteToUi({ ...note }, text, title);
        return;
      }
      this.applyLiveNoteToUi({ ...note });
    } catch { /* Keep the editor intact if local storage cannot be read. */ }
  }

  public loadFolders(): void {
    try {
      const storedFolders = this.getStoredFolders();
      const folderMap = new Map<string, Folder>();
      for (const folder of storedFolders ?? []) {
        if (folder.deleted) continue;
        const name = (folder?.name ?? '').trim();
        if (!name) continue;
        folderMap.set(name.toLowerCase(), {
          id: folder.id,
          name,
          last_modified: folder?.last_modified ?? Date.now(),
          deleted: false,
        });
      }
      for (const note of this.notes ?? []) {
        const name = (note?.folder ?? '').trim();
        if (!name || folderMap.has(name.toLowerCase())) continue;
        folderMap.set(name.toLowerCase(), {
          id: this.normalizeFolderId((note as any)?.folder_id) ?? uuidv4(),
          name,
          last_modified: note?.last_modified ?? Date.now(),
          deleted: false,
        });
      }
      this.folders = Array.from(folderMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      this.folders = [];
    }
  }

  public folderPickerOpen = false;
  public folderPickerCreating = false;
  public folderPickerQuery = '';
  public folderPickerTarget = '__all__';
  public folderPickerName = '';

  public get filteredMoveFolders(): Folder[] {
    const query = this.folderPickerQuery.trim().toLocaleLowerCase();
    return this.folders.filter(folder => folder.name.toLocaleLowerCase().includes(query));
  }

  public async selectFolder(): Promise<void> {
    this.folderPickerTarget = this.currentNote?.folder?.trim() || '__all__';
    this.folderPickerQuery = ''; this.folderPickerName = '';
    this.folderPickerCreating = false; this.folderPickerOpen = true;
  }

  public focusFolderPicker(event: Event): void {
    const modal = event.target as HTMLElement;
    modal.querySelector<HTMLInputElement>(this.folderPickerCreating ? '[name="newFolderName"]' : '[name="folderSearch"]')?.focus();
  }

  public async createFolder(): Promise<void> {
    if (!this.folderPickerOpen) await this.selectFolder();
    this.folderPickerCreating = true; this.folderPickerName = '';
    setTimeout(() => document.querySelector<HTMLInputElement>('ion-modal.folder-picker-modal [name="newFolderName"]')?.focus());
  }

  public onFolderPicked(pick:{folderName:string;create:boolean}):void {
    this.folderPickerCreating=pick.create;this.folderPickerName=pick.folderName;this.folderPickerTarget=pick.folderName;
    this.confirmFolderPicker();
  }
  public confirmFolderPicker(): void {
    let target = this.folderPickerTarget === '__all__' ? '' : this.folderPickerTarget;
    if (this.folderPickerCreating) {
      const name = this.folderPickerName.trim();
      if (!name || name.length > 80) return;
      const existing = this.folders.find(folder => folder.name.toLocaleLowerCase() === name.toLocaleLowerCase());
      if (existing) target = existing.name;
      else {
        const stored = this.getStoredFolders().find(folder => folder.name.toLocaleLowerCase() === name.toLocaleLowerCase());
        const folder = {...stored, id: stored?.id ?? uuidv4(), name, last_modified: Date.now(), deleted:false};
        this.folders = [...this.folders, folder].sort((a,b) => a.name.localeCompare(b.name));
        target = name;
      }
    }
    const folderId = this.folders.find(folder => folder.name === target)?.id ?? null;
    if (target && !folderId) return;
    if (!this.currentNote) {
      this.currentNote = {id:this.notes_id as string, text:this.note_text ?? '', title:this.note_title ?? t('uiUntitledNote'), folder:target, folder_id:folderId, protected:false, auto_wipe:true, last_modified:Date.now()};
    } else {
      this.currentNote.folder = target;
      this.currentNote.folder_id = folderId;
      this.currentNote.last_modified = nextNoteVersion([this.currentNote]);
    }
    this.folderPickerOpen = false;
    this.syncFoldersManifest(); this.save(null);
  }

  private syncFoldersManifest(): void {
    this.uploadFoldersState().then(() => {});
  }

  public async togglePinned(): Promise<void> {
    if (!this.currentNote) {
      this.currentNote = { id: this.notes_id as string, text: this.note_text ?? '', title: this.note_title ?? t('uiUntitledNote'), favorite: false, pinned: false, folder: '', folder_id: null, protected: false, auto_wipe: true, last_modified: Date.now() };
    }
    this.currentNote.pinned = !this.currentNote.pinned;
    this.currentNote.last_modified = nextNoteVersion([this.currentNote]);
    this.save(null, true);
  }

  public async toggleFavorite(): Promise<void> {
    if (!this.currentNote) {
      this.currentNote = { id: this.notes_id as string, text: this.note_text ?? '', title: this.note_title ?? t('uiUntitledNote'), favorite: false, pinned: false, folder: '', folder_id: null, protected: false, auto_wipe: true, last_modified: Date.now() };
    }
    this.currentNote.favorite = !this.currentNote.favorite;
    this.currentNote.last_modified = nextNoteVersion([this.currentNote]);
    this.save(null, true);
  }

  public isPinned(): boolean {
    return !!this.currentNote?.pinned;
  }

  public isFavorite(): boolean {
    return !!this.currentNote?.favorite;
  }

  public folderDisplayName(): string {
    return (this.currentNote?.folder ?? '').trim() || t('uiAllNotes');
  }

  // should be called on key enter.
  save(ev: any, immediateSync = false) {
    if (this.notes_id === null) return;
    if (this.note_locked) return;

    const plainText = this.note_text ?? '';
    const plainTitle = this.note_title ?? '';

    const textForEncrypt = plainText.length > 0 ? plainText : ' ';
    const titleForEncrypt = plainTitle;

    let encryptedText = textForEncrypt;
    let encryptedTitle = titleForEncrypt;

    if ((this.notes_password_stored ?? '').length > 1) {
      encryptedText = this.cryptoService.encrypt(textForEncrypt, this.notes_password_stored);
      encryptedTitle = this.cryptoService.encrypt(titleForEncrypt, this.notes_password_stored);
    }

    let protectedNote = false;
    if (this.currentNote !== null) protectedNote = !!this.currentNote.protected;

    const formattedDate = formatAppDate(Date.now(), {weekday: 'long', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'});

    const note: NoteV1 = {
      ...nextLocalRevision(this.currentNote),
      base_version: this.currentNote?.base_version,
      id: this.notes_id,
      title: encryptedTitle && encryptedTitle.length ? encryptedTitle : formattedDate,
      last_modified: nextNoteVersion(this.currentNote ? [this.currentNote] : []),
      text: encryptedText,
      protected: protectedNote,
      auto_wipe: this.currentNote?.auto_wipe ?? true,
      favorite: !!this.currentNote?.favorite,
      pinned: !!this.currentNote?.pinned,
      folder: (this.currentNote?.folder ?? '').trim(),
      folder_id: this.currentNote?.folder_id ?? null,
    };

    // Read current local state so saving this editor cannot erase notes synced in another view.
    try {
      const stored = this.notesService.getNotes();
      const plain = this.notesService.appHasPasswordChallenge()
        ? this.cryptoService.decrypt(stored, this.notesService.getNotesAppPassword()) : stored;
      const current = JSON.parse(plain || '[]');
      if (!Array.isArray(current)) throw new Error('Invalid notes storage');
      this.notes = current;
    } catch {
      void this.toastController.create({message: t('uiSavedNotesCouldNotBeReadKeepThis'), duration: 5000, color: 'danger'}).then(toast => toast.present());
      return;
    }

    if (this.notes === null) {
      this.notes = [note];
    } else {
      let found = false;
      for (let i = 0; i < this.notes.length; i++) {
        if (this.notes[i].id === this.notes_id) {
          this.notes[i] = note;
          found = true;
          break;
        }
      }
      if (!found) this.notes.push(note);
    }

    this.notesService.markPendingMutation(note.id, 'update', Number(note.last_modified));
    this.currentNote = note;
    this.notesService.currentNote = this.currentNote;
    this.storeNoteInStorage(true, false, immediateSync).catch(async () => {
      const toast = await this.toastController.create({message: t('uiTheNoteCouldNotBeSavedKeepThis'), duration: 5000, color: 'danger'});
      await toast.present();
    });
    this.notesService.setNoteIsUpdatedSubject(true)
  }

  async storeNoteInStorage(serverSync = true, forceDownloadOnHome = false, immediateSync = false) {
    if (this.notesService.appHasPasswordChallenge()) {
      const encryptedNotesSave = this.cryptoService.encrypt(
        JSON.stringify(this.notes),
        this.notesService.getNotesAppPassword()
      );
      this.notesService.setNotes(encryptedNotesSave);
    } else {
      this.notesService.setNotes(JSON.stringify(this.notes));
    }

    if (forceDownloadOnHome) {
      this.dataService.setForceDownloadOnHome(true);
    }

    await this.notesService.flushPersistence();
    if(this.viewActive && this.notes_id && this.notes.some(note=>note.id===this.notes_id))localStorage.setItem('recentOpenedNoteId',this.notes_id);
    const notesToSend = this.notes.filter(note => note.id === this.notes_id).map(note => ({ ...note }));

    if (serverSync && this.authService.isLoggedIn && notesToSend.length) {
      await this.notesApiV1Service.upload(0, notesToSend, undefined, [], true, immediateSync);
      clearTimeout(this.saveTimeout);
      if (immediateSync) await this.syncWorker.trySync();
      else this.saveTimeout = window.setTimeout(() => { void this.syncWorker.trySync(); }, 500);
      if (this.viewActive && this.liveNoteTimer == null) this.startLiveNotePolling();
    }
  }

  public back() {
    this.navController.back();
  }

  public async askforNotePassword() {
    if (this.unlockPromptOpen || !this.viewActive) return;
    this.unlockPromptOpen = true;
    const noteId = this.notes_id;
    try {
      const modal = await this.modalCtrl.create({
        component: NoteLockedModalComponent,
        cssClass: 'confirmation-popup',
        componentProps: { validatePassword: async (password: string) => {
          if (!this.viewActive || this.notes_id !== noteId) return false;
          const ok = this.decryptNote(password, this.currentNote);
          if (ok) {
            this.notes_password_stored = password;
            this.notesService.notesPasswordStored = password;
            this.notesService.isNoteTemporaryDescripted = true;
          }
          return ok;
        } },
      });
      await modal.present();
      await modal.onDidDismiss();
    } finally { this.unlockPromptOpen = false; }
  }

  private decryptNote(notePassword: string, noteToDecrypt: NoteV1 | any): boolean {
    if (!notePassword?.length) return false;

    let decryptedText: string | null = null;

    try {
      decryptedText = this.cryptoService.decrypt(noteToDecrypt.text, notePassword);
    } catch (e) {
      console.error(e);
      return false;
    }

    if (!decryptedText?.length) return false;

    let decryptedTitle = '';
    try {
      decryptedTitle = this.cryptoService.decrypt(noteToDecrypt.title, notePassword);
    } catch (e) {
      // title may be empty or fail silently
    }

    this.note_text = decryptedText;
    this.note_title = decryptedTitle;
    this.note_locked = false;

    return true;
  }

  public async dismissModal() {
    await this.modal.dismiss();
  }

  public notesPasswordChange() {
    this.passwordStrength = 0;

    if (this.notes_password_input.length == 0) {
      this.passwordStrengthHelperText = this.allTranslations.passwordAtLeastLength;
      return;
    }

    if (this.notes_password_input.length > 4) this.passwordStrength += 1;

    if (/[a-z]/.test(this.notes_password_input) && /[A-Z]/.test(this.notes_password_input)) {
      this.passwordStrength += 1;
      this.upperLower = true;
    } else {
      this.upperLower = false;
    }

    if (/\d/.test(this.notes_password_input)) this.passwordStrength += 1;

    if (/[^a-zA-Z\d]/.test(this.notes_password_input)) {
      this.passwordStrength += 1;
      this.specialChar = true;
    } else {
      this.specialChar = false;
    }

    if (this.notes_password_input.length >= 6) {
      this.passwordStrength += 1;
      this.strongPass = true;
    } else {
      this.strongPass = false;
    }

    if (this.passwordStrength < 2) {
      this.passwordStrengthHelperText = this.allTranslations.weakPassword;
    } else if (this.passwordStrength === 2) {
      this.passwordStrengthHelperText = this.allTranslations.averagePassword;
    } else if (this.passwordStrength === 3) {
      this.passwordStrengthHelperText = this.allTranslations.goodPassword;
    } else {
      this.passwordStrengthHelperText = this.allTranslations.greatPassword;
    }
  }

  public async lockNote() {
    this.lockError = '';
    if (this.notes_password_input.length < 6) { this.lockError = t('uiUseAtLeast6Characters'); return; }
    if (this.notes_password_input !== this.notes_password_confirm) { this.lockError = t('uiThePasswordsDoNotMatch'); return; }

    this.notes_password_stored = this.notes_password_input;

    const decryptedText = this.note_text;
    const decryptedTitle = this.note_title;

    const encryptedText = this.cryptoService.encrypt(this.note_text, this.notes_password_stored);
    const encryptedTitle = this.cryptoService.encrypt(this.note_title, this.notes_password_stored);

    if (this.currentNote) {
      this.currentNote.protected = true;
      this.currentNote.text = encryptedText;
      this.currentNote.title = encryptedTitle;
    }

    const newNotes: NoteV1[] = [];
    for (let i = 0; i < this.notes.length; i++) {
      const note = this.notes[i];
      if (note.id === this.notes_id) {
        const updated: NoteV1 = {
          ...note,
          ...(this.currentNote as NoteV1),
          ...nextLocalRevision(note),
          last_modified: Date.now(),
        };
        newNotes.push(updated);
      } else {
        newNotes.push(note);
      }
    }
    this.notes = newNotes;

    this.storeNoteInStorage(true);

    if (this.currentNote) {
      this.currentNote.text = decryptedText;
      this.currentNote.title = decryptedTitle;
    }

    this.notes_password_confirm = '';
    this.notes_password_input = '';

    this.notesService.setNoteIsUpdatedSubject(true);
    await this.navController.navigateForward('/');
    await this.dismissModal();
  }

  public async removeLock() {
    const alert = await this.alertCtrl.create({
      header: this.allTranslations.warningCap,
      subHeader: this.allTranslations.areYouSureYouWantToRemoveThePasswordForTheNote,
      buttons: [
        {
          text: this.allTranslations.cancel,
          role: 'cancel',
        },
        {
          text: this.allTranslations.removeLock,
          role: 'confirm',
          handler: () => {
            for (let i = 0; i < this.notes.length; i++) {
              if (this.notes[i].id === this.notes_id) {
                this.notes[i].text = this.note_text;
                this.notes[i].title = this.note_title;
                Object.assign(this.notes[i],nextLocalRevision(this.notes[i]));
                this.notes[i].last_modified = nextNoteVersion([this.notes[i]]);
                this.notes[i].protected = false;
                this.currentNote = this.notes[i];
                this.notes_password_stored = '';
                break;
              }
            }

            if (this.authService.isLoggedIn) {
              this.stopSyncing = true;
              this.notesApiV1Service.upload(0, this.notes);
              this.stopSyncing = false;
            }

            this.storeNoteInStorage(true);
            this.modal.dismiss();
          },
        },
      ],
    });

    await alert.present();
  }

  @HostListener('window:stellar:note-lock-request', ['$event'])
  public onLockRequest(event: Event): void {
    if (this.viewActive && (event as CustomEvent).detail?.id === this.notes_id) void this.openLockModal();
  }

  public async openLockModal() {
    if (this.note_locked) { await this.askforNotePassword(); return; }
    this.lockError = '';
    this.save(null);
    await this.modal.present();
  }

  public getProtected() {
    return this.currentNote?.protected;
  }

  public async deleteNote() {
    const modal = await this.modalCtrl.create({
      component: DeleteNoteModalComponent,
      cssClass: 'confirmation-popup',
      componentProps: { isSingleDelete: true, recoverable: !!this.notesService.trashEnabled },
    });

    modal.onDidDismiss().then(async (data) => {
      if (data && data.data) {
        const { confirm } = data.data;
        if (confirm) {
          const capturedIds=await this.notesService.captureTrash?.(this.notes.filter(note=>note.id===this.notes_id)) ?? [];
          for (let i = 0; i < this.notes.length; i++) {
            if (this.notes[i].id === this.notes_id) {
              this.notesService.markPendingMutation?.(this.notes[i].id,'delete');
              this.notes[i].deleted = true;

              if (this.authService.isLoggedIn) {
                this.notesApiV1Service.deleteNotes([this.notes[i].id]).then(() => {});
              }

              this.notes.splice(i, 1);
              break;
            }
          }

          await this.storeNoteInStorage(true, this.newlyCreatedNote);
          this.currentNote = null;
          this.notesService.setNoteIsUpdatedSubject(true);
          await this.navController.navigateForward('/?hide_ids=' + this.notes_id);
          if(capturedIds.length) {
            const toast=await this.toastController.create({message:t('movedToTrash'),duration:5000,buttons:[{text:t('undo'),handler:()=>{void this.undoTrash(capturedIds);}}]});await toast.present();
          }
        }
      }
    });

    return await modal.present();
  }

  private async undoTrash(ids:string[]):Promise<void> {
    const restored=await this.notesService.restoreTrash(ids);
    if(this.authService.isLoggedIn && restored.length)await this.notesApiV1Service.upload(0,restored,undefined,[],true,true);
  }

  onSave(event: any, type: string = 'note_text'): void {
    this.notesService.selectedNoteId = this.notes_id;
    if (type === 'note_text') {
      this.note_text = event;
    } else {
      this.note_title = event;
    }

    this.typing = true;
    clearTimeout(this.typingTimeout);
    this.typingTimeout = setTimeout(() => { this.typing = false; this.refreshSyncedNote(); }, 10_000);

    clearTimeout(this.saveTimeout);
    this.save(null);
  }
}
