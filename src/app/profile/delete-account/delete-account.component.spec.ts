import { ElementRef } from '@angular/core';
import { DeleteAccountComponent } from './delete-account.component';
import { IdentityAuthService } from '../../services/identity-auth.service';
import { AuthService } from '../../services/auth.service';
import { DataService } from '../../services/data.service';
import { SecureStorageService } from '../../services/secure-storage.service';
import { ModalController } from '@ionic/angular';
import { of, throwError } from 'rxjs';

function dialog() {
  const auth = {deleteAccount: jasmine.createSpy().and.resolveTo()};
  const data = {clearAppData: jasmine.createSpy().and.resolveTo()};
  const secure = {getItem: jasmine.createSpy().and.resolveTo(JSON.stringify({id:'42',email:'qa@example.com'}))};
  const modal = {getTop: jasmine.createSpy().and.resolveTo({}), dismiss:jasmine.createSpy().and.resolveTo()};
  const component = new DeleteAccountComponent(auth as any,data as any,secure as any,modal as any,new ElementRef(document.createElement('app-delete-account')));
  (component as any).reload = jasmine.createSpy('reload');
  return {component,auth,data,secure,modal};
}

describe('Native account deletion safety',()=>{
  it('requires password, acknowledgement and a separate confirmation',async()=>{
    const {component:c,auth,data}=dialog(); await c.ngOnInit();
    await c.remove();c.review();expect(c.confirming).toBeFalse();
    c.password='synthetic';c.review();expect(c.confirming).toBeFalse();
    c.acknowledged=true;await c.remove();expect(auth.deleteAccount).not.toHaveBeenCalled();
    c.review();expect(c.confirming).toBeTrue();expect(data.clearAppData).not.toHaveBeenCalled();
  });
  for(const reason of ['wrong password','offline','unverified response']) {
    it(`preserves login and notes after ${reason}`,async()=>{
      const {component:c,auth,data}=dialog();await c.ngOnInit();
      auth.deleteAccount.and.rejectWith(new Error(reason));
      c.password='synthetic';c.acknowledged=true;c.review();await c.remove();
      expect(data.clearAppData).not.toHaveBeenCalled();expect(c.deleted).toBeFalse();
      expect(c.isSaving).toBeFalse();expect(c.errorKey).toBe('unableToDeleteAccount');
    });
  }
  it('blocks dismissal only while the request is in flight on its own modal',async()=>{
    const {component:c}=dialog();const overlay=document.createElement('ion-modal');
    const host=(c as any).element.nativeElement;overlay.append(host);c.ngAfterViewInit();
    expect(await (overlay.canDismiss as any)()).toBeTrue();c.isSaving=true;
    expect(await (overlay.canDismiss as any)()).toBeFalse();c.isSaving=false;
    expect(await (overlay.canDismiss as any)()).toBeTrue();
  });
  it('cancel and destruction discard the password without deleting anything',async()=>{
    const {component:c,auth,data,modal}=dialog();await c.ngOnInit();c.password='synthetic';c.cancel();c.ngOnDestroy();
    expect(c.password).toBe('');expect(modal.dismiss).toHaveBeenCalled();expect(auth.deleteAccount).not.toHaveBeenCalled();expect(data.clearAppData).not.toHaveBeenCalled();
  });
  it('suppresses duplicate submissions and clears only after server success',async()=>{
    const {component:c,auth,data}=dialog();await c.ngOnInit();let finish!:()=>void;
    auth.deleteAccount.and.returnValue(new Promise<void>(resolve=>finish=resolve));
    c.password='synthetic';c.acknowledged=true;c.review();const pending=c.remove();await c.remove();c.cancel();
    expect(auth.deleteAccount).toHaveBeenCalledTimes(1);expect(data.clearAppData).not.toHaveBeenCalled();
    finish();await pending;expect(data.clearAppData).toHaveBeenCalledTimes(1);expect(c.password).toBe('');
  });
  it('does not clear another account after an account switch',async()=>{
    const {component:c,data,secure}=dialog();await c.ngOnInit();
    secure.getItem.and.resolveTo(JSON.stringify({id:'99',email:'other@example.com'}));
    c.password='synthetic';c.acknowledged=true;c.review();await c.remove();expect(data.clearAppData).not.toHaveBeenCalled();
  });
});

describe('Account deletion API selection',()=>{
  function service(version='2') {
    const store={getItem:async(key:string)=>({ssUser:JSON.stringify({id:'42'}),ssAuthVersion:version,ssToken:'qa-token'} as any)[key]??null};
    const identity={deleteAccount:jasmine.createSpy().and.resolveTo()};
    const http={post:jasmine.createSpy().and.returnValue(of({response_code:200}))};
    const auth:any=Object.create(AuthService.prototype);Object.assign(auth,{secureStorageService:store,identity,http});
    return {auth,identity,http};
  }
  it('uses the existing password-authorized OPAQUE delete flow',async()=>{
    const {auth,identity,http}=service();await auth.deleteAccount('synthetic','42');
    expect(identity.deleteAccount).toHaveBeenCalledWith('synthetic','42');expect(http.post).not.toHaveBeenCalled();
  });
  it('rejects a switched account without sending any request',async()=>{
    const {auth,identity,http}=service();await expectAsync(auth.deleteAccount('synthetic','99')).toBeRejected();
    expect(identity.deleteAccount).not.toHaveBeenCalled();expect(http.post).not.toHaveBeenCalled();
  });
  it('uses the same legacy endpoint and body as mobile',async()=>{
    const {auth,http}=service('1');await auth.deleteAccount('synthetic','42');
    expect(http.post.calls.mostRecent().args[0]).toContain('api/v1/logincontroller/deleteuser');
    expect(http.post.calls.mostRecent().args[1]).toEqual({current_password:'synthetic'});
  });
  it('rejects non-success and transport failures',async()=>{
    const {auth,http}=service('1');http.post.and.returnValue(of({response_code:401}));
    await expectAsync(auth.deleteAccount('synthetic','42')).toBeRejected();
    http.post.and.returnValue(throwError(()=>new Error('offline')));await expectAsync(auth.deleteAccount('synthetic','42')).toBeRejected();
  });
});

describe('OPAQUE deletion session binding',()=>{
  for(const variation of ['valid','expired','wrong-account','wrong-token','wrong-email']) {
    it(`checks ${variation} session before authorizing deletion`,async()=>{
      const session={accountId:variation==='wrong-account'?'99':'42',email:'qa@example.com',tokenId:variation==='wrong-token'?'other':'token',expiresAt:new Date(Date.now()+(variation==='expired'?-60000:60000)).toISOString()};
      const store={getItem:async(key:string)=>({ssIdentitySession:JSON.stringify(session),ssUser:JSON.stringify({id:'42',email:variation==='wrong-email'?'other@example.com':'qa@example.com'}),ssAuthVersion:'2'} as any)[key]??null};
      const client={removeAccount:jasmine.createSpy().and.resolveTo()};
      const identity:any=Object.create(IdentityAuthService.prototype);Object.assign(identity,{secure:store,ensureSession:async()=> 'token|synthetic',client:async()=>client});
      if(variation==='valid') {await identity.deleteAccount('synthetic','42');expect(client.removeAccount).toHaveBeenCalledWith({accountId:'42',email:'qa@example.com',token:'token|synthetic'},'synthetic');}
      else {await expectAsync(identity.deleteAccount('synthetic','42')).toBeRejected();expect(client.removeAccount).not.toHaveBeenCalled();}
    });
  }
});

import { TestBed } from '@angular/core/testing';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { APP_CATALOGS } from '../../i18n';

describe('Rendered account deletion confirmation',()=>{
  let mocks:ReturnType<typeof dialog>;
  beforeEach(async()=>{
    mocks=dialog();
    await TestBed.configureTestingModule({imports:[DeleteAccountComponent,TranslateModule.forRoot()],providers:[
      {provide:AuthService,useValue:mocks.auth},{provide:DataService,useValue:mocks.data},
      {provide:SecureStorageService,useValue:mocks.secure},{provide:ModalController,useValue:mocks.modal}
    ]}).overrideProvider(ModalController,{useValue:mocks.modal}).compileComponents();
    const translate=TestBed.inject(TranslateService);translate.setTranslation('en',APP_CATALOGS.en);translate.use('en');
  });
  it('shows the signed-in email, permanent local-data warning and a working close button',async()=>{
    const fixture=TestBed.createComponent(DeleteAccountComponent);fixture.detectChanges();await fixture.whenStable();fixture.detectChanges();
    const element:HTMLElement=fixture.nativeElement;
    expect(element.textContent).toContain('qa@example.com');expect(element.textContent).toContain('Local notes on this computer will also be removed');
    (element.querySelector('button[aria-label="Close"]') as HTMLButtonElement).click();
    expect(mocks.modal.dismiss).toHaveBeenCalled();expect(mocks.auth.deleteAccount).not.toHaveBeenCalled();
  });
  it('does not send a request until the second confirmation is clicked',async()=>{
    const fixture=TestBed.createComponent(DeleteAccountComponent);fixture.detectChanges();await fixture.whenStable();
    const c=fixture.componentInstance;c.password='synthetic';c.acknowledged=true;fixture.detectChanges();
    fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));fixture.detectChanges();
    expect(c.confirming).toBeTrue();expect(mocks.auth.deleteAccount).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain(APP_CATALOGS.en['deleteAccountConfirmMessage']);
    const cancel=Array.from(fixture.nativeElement.querySelectorAll('.actions button'))[0] as HTMLButtonElement;cancel.click();fixture.detectChanges();
    expect(c.confirming).toBeFalse();expect(mocks.data.clearAppData).not.toHaveBeenCalled();
  });
});
