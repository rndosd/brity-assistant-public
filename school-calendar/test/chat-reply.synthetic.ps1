# Run with pwsh -NoProfile -File test/chat-reply.synthetic.ps1
# Only read the adapter's function definitions. Do not source its entry point
# or the Brity collector. Delivery is bound only to the fake controls below.
$ErrorActionPreference='Stop'
$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path (Join-Path $PSScriptRoot '../chat-reply.ps1')),[ref]$null,[ref]$errors)
if($errors.Count){throw 'chat-reply.ps1 parse failed'}
$clock=[Diagnostics.Stopwatch]::StartNew()
foreach($n in $ast.FindAll({param($e) $e -is [System.Management.Automation.Language.FunctionDefinitionAst]},$true)){
 if($n.Name -in 'Assert-Ready','Get-PersonFromLabels','Get-MatchingRows','Resolve-OriginalRecipient','Resolve-ReplyRequest','Confirm-People','Confirm-UploadLabels','Confirm-SentPeople','Confirm-SentFiles','Confirm-SentRows','Test-SentBody','Normalize-Body','Test-ConfirmationText','Invoke-ApprovedDelivery','Invoke-DeliveryOnce','Wait-ReplyState','Find-NewSentRow','Read-SentProof'){. ([scriptblock]::Create($n.Extent.Text))}
}
$count=0
function Reject([scriptblock]$bad){
 $caught=$false
 try{& $bad}catch{if($_.Exception.Message -ne 'unverified'){throw};$caught=$true}
 if(!$caught){throw "Expected reject $bad"}
 $script:count++
}
function Accept([scriptblock]$valid){& $valid;$script:count++}
$j='{"autoSend":true,"compose":true,"recipients":[{"name":"가상가","org":"예시학교"},{"name":"가상나","org":"예시학교"}],"subject":"가상 제목","body":"가상 본문","collector":"x","attachments":[{"path":"C:\\mock\\a.xlsx","size":123,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},{"path":"C:\\mock\\b.txt","size":22,"sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}'
$req=ConvertFrom-Json -InputObject $j -AsHashtable
$plan=Resolve-ReplyRequest $req
$people=$plan.people
$files=$plan.files
Accept{Assert-Ready ($plan.isNew -and $plan.auto -and $plan.people.Count -eq 2 -and $plan.files.Count -eq 2)}
Accept{Confirm-People @($people[1],$people[0]) $people}
Reject{Confirm-People @($people[0],$people[0]) $people}
Reject{Confirm-People @(@{name='가상가';org='다른학교'},$people[1]) $people}
Reject{Confirm-People @($people[0]) $people}
Accept{Confirm-SentPeople '가상가, 가상나' $people}
Reject{Confirm-SentPeople '가상가 외 1명' $people}
Reject{Confirm-SentPeople '가상가, 가상다' $people}
Accept{Confirm-UploadLabels @('b.txt 22 B 선택','a.xlsx 123 B 선택') $files}
Reject{Confirm-UploadLabels @('b.txt 20 B 선택','a.xlsx 123 B 선택') $files}
Reject{Confirm-UploadLabels @('b.txt 22 B 선택') $files}
Accept{Confirm-SentFiles @('b.txt','22 B','a.xlsx','123 B') @() $files}
Reject{Confirm-SentFiles @('b.txt','123 B','a.xlsx','22 B') @() $files}
Reject{Confirm-SentFiles @('b.txt','22 B','a.xlsx','123 B') @('b.txt','d.xlsx') $files}
Accept{Confirm-SentFiles @('x') @() @()}
Reject{Confirm-SentFiles @('x','1 B') @() @()}
Accept{Assert-Ready (Test-ConfirmationText '쪽지를 보내시겠습니까?')}
Reject{Assert-Ready (Test-ConfirmationText '첨부가 빠졌습니다. 쪽지를 보내시겠습니까?')}
Reject{Assert-Ready (Test-ConfirmationText '취소하시겠습니까?')}
$req.autoSend='true'
Reject{Resolve-ReplyRequest $req}
$req.autoSend=$true
$req.attachments[1].path=$req.attachments[0].path
Reject{Resolve-ReplyRequest $req}
$req=ConvertFrom-Json -InputObject $j -AsHashtable
$req.recipients[1]=$req.recipients[0]
Reject{Resolve-ReplyRequest $req}
$req=ConvertFrom-Json -InputObject $j -AsHashtable
$req.compose=$false
$req.note=@{id='mock';title='test';body='mock';sender='a';org='school';datetime='2026-12-17 12:12'}
Accept{Assert-Ready (!(Resolve-ReplyRequest $req).isNew)}
$req.recipients=@(@{name='나에게';org=''})
Reject{Resolve-ReplyRequest $req}
$req.compose=$true
Accept{Assert-Ready (Resolve-ReplyRequest $req).isNew}
Accept{Assert-Ready ((Resolve-ReplyRequest @{collector='collector';compose=$true;recipient='나에게';body='본문';subject='제목';attachment=''}).auto -eq $false)}

# Isolated synthetic controls only. Never load the real collector.
enum DummyControl { Text; Button }
$CT=[DummyControl]
$handle=[IntPtr]11
$main=@{Current=@{NativeWindowHandle=10}}
$brityPid=50
$request=@{autoSend=$true}
$auto=$true
$script:attempted=$false
function New-Fake([string]$name,[DummyControl]$kind){
 $desc=[pscustomobject]@{Name=$name;ControlType=$kind;ProcessId=50;IsEnabled=$true;IsOffscreen=$false}
 [pscustomobject]@{Current=$desc;Cached=$desc}
}
$sendBtn=New-Fake '보내기' Button
$confirmBtn=New-Fake '예' Button
$prompt=New-Fake '보내시겠습니까?' Text
$base=@($sendBtn,(New-Fake '가상본문' Text))
function Get-ComposerElements($compose) {
 if(!$script:calls.Count){$base}else{$next}
}
function Get-ComposeHandles { if($next.Count){ $handle } }
function Confirm-Window {}
function Confirm-Draft {Assert-Ready (!$draftMismatch)}
function Assert-BrityWindows {}
function Invoke-El($btn){$script:calls+=$btn.Current.Name;return $true}
$script:attempted=$false
$script:calls=@()
$next=@($confirmBtn,$prompt)
Accept{Invoke-ApprovedDelivery;Assert-Ready (($script:calls -join ',') -ceq '보내기,예')}
Reject{Invoke-ApprovedDelivery}
Accept{Assert-Ready (($script:calls -join ',') -ceq '보내기,예')}
$script:attempted=$false
$script:calls=@()
$next=@()
Accept{Invoke-ApprovedDelivery;Assert-Ready (($script:calls -join ',') -ceq '보내기')}
$script:attempted=$false
$script:calls=@()
$next=@((New-Fake '보내기 close' Text),(New-Fake 'close' Button),(New-Fake '발신하시겠습니까?' Text),(New-Fake '취소' Button),(New-Fake '확인' Button))
Accept{Invoke-ApprovedDelivery;Assert-Ready (($script:calls -join ',') -ceq '보내기,확인')}
$script:attempted=$false
$script:calls=@()
$next=@($confirmBtn,$prompt,(New-Fake '경고' Text))
Reject{Invoke-ApprovedDelivery}
Accept{Assert-Ready (($script:calls -join ',') -ceq '보내기')}
$script:attempted=$false
$script:calls=@()
$next=@($confirmBtn,$prompt,$confirmBtn)
Reject{Invoke-ApprovedDelivery}
Accept{Assert-Ready (($script:calls -join ',') -ceq '보내기')}
$script:attempted=$false
$script:calls=@()
$draftMismatch=$true
Reject{Invoke-ApprovedDelivery}
Accept{Assert-Ready (!$script:calls.Count)}
$draftMismatch=$false
$request.autoSend=$false
Reject{Invoke-ApprovedDelivery}
Accept{Assert-Ready (!$script:calls.Count)}
$people=@(1..10|ForEach-Object { @{name="가상$_";org='교사 / 업무 / 예시학교'} })
$rows=@($people|ForEach-Object { @{name=$_.name;org=$_.org;visible=$true} })
Accept{ Assert-Ready ((Get-PersonFromLabels @('가상1','교사','업무 / 예시학교')).org -ceq $people[0].org) }
Accept{ Assert-Ready ((Get-PersonFromLabels @('가상1','예시학교')).org -ceq '예시학교') }
Accept{ Assert-Ready (!(Get-PersonFromLabels @('가상1','학교','','다른 사람'))) }
Accept{ Assert-Ready (@(Get-MatchingRows $rows $people).Count -eq 10) }
Accept{ Assert-Ready (@(Get-MatchingRows $rows $people[0..2]).Count -eq 3) }
Reject{ Get-MatchingRows ($rows+@($rows[0])) $people }
$rows[1].visible=$false
$rows[2].org='다른학교'
Accept{ Assert-Ready (@(Get-MatchingRows $rows $people).Count -eq 8) }
$bs=@(@{name='두번째.xlsx';top=300;height=24},@{name='첫번째.xlsx';top=336;height=24})
$fs=@(@{leaf='첫번째.xlsx';display='1.43 KB'},@{leaf='두번째.xlsx';display='1.45 KB'})
$sz=@(@{display='2.88 KB';center=270},@{display='1.45 KB';center=311},@{display='1.43 KB';center=348})
Accept{Confirm-SentRows $bs $sz $fs}
Accept{Confirm-SentRows $bs $sz[1..2] $fs}
Reject{Confirm-SentRows $bs $sz[0..1] $fs}
$sz[1].display='1.43 KB'
Reject{Confirm-SentRows $bs $sz $fs}
$chip=@{name='가상';org='교사 / 부서 / 학교'}
Accept{Assert-Ready ((Resolve-OriginalRecipient @($chip) '가상' '학교').org -ceq $chip.org)}
Reject{Resolve-OriginalRecipient @($chip) '가상' '교'}
Reject{Resolve-OriginalRecipient @($chip) '다른사람' '학교'}
Reject{Resolve-OriginalRecipient @($chip,$chip) '가상' '학교'}
$sampleQuote = "---- Original ----`n원문"
$sampleBody = "가상`n`n답장`n`n" + $sampleQuote
Accept{Assert-Ready (Test-SentBody $sampleBody $sampleBody $sampleQuote)}
Accept{Assert-Ready (Test-SentBody ("가상`n`n답장`n"+$sampleQuote) $sampleBody $sampleQuote)}
Reject{Assert-Ready (Test-SentBody ("가상`n답장`n"+$sampleQuote) $sampleBody $sampleQuote)}
Reject{Assert-Ready (Test-SentBody ("가상`n`n답장`n"+$sampleQuote+'변경') $sampleBody $sampleQuote)}
Reject{Assert-Ready (Test-SentBody ("가상`n`n답장`n"+$sampleQuote) $sampleBody '')}
# A destroyed confirmation control is not proof of delivery. No second click.
$script:sendCalls=0
function Invoke-ApprovedDelivery { $script:sendCalls++; throw 'unverified' }
function Get-ComposeHandles { if ($open) { 123 } }
$script:attempted=$false
$open=$false
Reject{ Invoke-DeliveryOnce }
$script:attempted=$true
$open=$true
Reject{ Invoke-DeliveryOnce }
$open=$false
Accept{ Assert-Ready ($null -eq (Invoke-DeliveryOnce) -and $script:sendCalls -eq 3) }
# Recovery is read-only. All adapter and collector bindings below are doubles.
function Get-ComposeHandles {}
function Select-NoteFolder($name) { Assert-Ready ($name -ceq '보낸 쪽지함') }
function Confirm-Folder($name) { Assert-Ready ($name -ceq '보낸 쪽지함') }
function Norm($v) { return $v.Trim() }
function Start-Sleep {}
function Wait-ReplyState([scriptblock]$check) {
    # Complete a polling window in one observation to exercise the outer pass.
    $got = & $check
    if (!$got) { throw 'unverified' }
    return $got
}
function Get-NoteRows {
    $script:reads++
    if ($scenario -eq 'late' -and $script:reads -eq 1) { return $baseline }
    if ($scenario -eq 'stale' -and $script:reads -eq 1) { throw 'UIA unavailable' }
    if ($scenario -eq 'ambiguous' -or ($scenario -eq 'late-duplicate' -and $script:reads -gt 1)) { $duplicate }
    if ($scenario -eq 'changed' -and $script:reads -gt 1) { $duplicate } else { $fresh }
    if ($scenario -ne 'no-anchor') { $baseline }
}
function Open-NoteRow($entry) {
    $script:opened++
    if ($scenario -eq 'lost-handle') { throw 'UIA stale' }
    return $true
}
function Read-Detail {
    $script:details++
    if ($scenario -eq 'late-detail' -and $script:details -eq 1) { return }
    return @{ title=$subject;body=$fullBody }
}
function Get-VerifiedDetail($v,$id) {
    if ($scenario -eq 'wrong-files') { throw 'unverified' }
    if ($scenario -eq 'wrong-id') { $id = 'wrong' }
    return @{status='verified';sentId=$id}
}
$subject='가상 제목'
$fullBody='가상 본문'
$quote=''
$oldTop='prev'
$previous=@('prev','prev2')
$note=@{id='original'}
$baseline=@{Current=@{AutomationId=$oldTop;Name='이전'}}
$fresh=@{Current=@{AutomationId='current';Name=$subject}}
$duplicate=@{Current=@{AutomationId='another';Name=$subject}}
$before=$script:sendCalls
foreach ($scenario in 'late','stale','lost-handle','late-detail','ambiguous','no-anchor','changed','late-duplicate','wrong-files','wrong-id') {
    $script:reads=$script:details=$script:opened=0
    if ($scenario -in 'late','stale','lost-handle','late-detail') {
        Accept{ Assert-Ready ((Read-SentProof).sentId -ceq 'current' -and $script:opened -eq 1) }
    } else { Reject{ Read-SentProof } }
    Accept{ Assert-Ready ($script:sendCalls -eq $before -and $script:opened -le 1) }
}
"cases: $count"
