# pwsh -NoProfile -NonInteractive -File chat-reply.ps1
# The caller supplies one UTF-8 JSON object, closes stdin and enforces a 165 s
# process timeout (a Windows accessibility provider can itself stop responding).
# Send exactly once only on explicit autoSend approval from the application.
param([string]$WarmCollector='')
$ErrorActionPreference = 'Stop'
$ProgressPreference = $WarningPreference = $InformationPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$clock = [Diagnostics.Stopwatch]::StartNew()

function Assert-Ready($ok) {
    if (!$ok -or $clock.Elapsed.TotalSeconds -ge 150) { throw 'unverified' }
}

function Wait-ReplyState([scriptblock]$check, [int]$seconds = 7, [int]$interval = 70) {
    $until = [math]::Min(150, $clock.Elapsed.TotalSeconds + $seconds)
    do {
        $found = & $check
        if ($found) { return $found }
        Start-Sleep -Milliseconds $interval
    } while ($clock.Elapsed.TotalSeconds -lt $until)
    throw 'unverified'
}

function Normalize-Body([string]$value) {
    return ($value -replace '\r\n?', "`n").Trim()
}

function Confirm-CollectorPath([string]$path) {
    # Never run an arbitrary path supplied by the calling chat.
    Assert-Ready ($path -match '^[A-Za-z]:[\\/]' -and $path -notmatch '[\x00-\x1f]')
    $canonical = [IO.Path]::GetFullPath($path)
    $roots = @()
    if ($PSScriptRoot -match '[\\/]school-calendar$') { $roots += "$PSScriptRoot/.." }
    if ($PSScriptRoot -match '[\\/]runtime[\\/]resources[\\/]app$') { $roots += "$PSScriptRoot/../../.." }
    $allowed = @($roots | ForEach-Object { [IO.Path]::GetFullPath("$_/collector/collect-notes.ps1") })
    Assert-Ready ($canonical -in $allowed)
    $folder = [IO.Path]::GetDirectoryName($canonical)
    $labels = [IO.Path]::Combine($folder,'labels.json')
    foreach ($p in $canonical, $folder, $labels) {
        Assert-Ready (!([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint))
    }
    return $canonical
}

function Get-OnlyElement($root, $property, $value) {
    $hits = $root.FindAll($TS::Descendants,(New-Cond $property $value))
    Assert-Ready ($hits.Count -eq 1)
    return $hits.Item(0)
}

function Get-ReplyField($root, [string]$id) {
    return Get-OnlyElement $root $AE::AutomationIdProperty $id
}

function Get-ValuePattern($field) {
    return $field.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
}

function Invoke-PreparationButton($button) {
    Assert-Ready ($button -and $button.Current.ProcessId -eq $brityPid -and
        $button.Current.ControlType -eq $CT::Button -and $button.Current.IsEnabled -and
        ($button.Current.Name -cin @('쪽지 메뉴','첨부파일 업로드','쪽지 쓰기','나에게') -or
         (Norm $button.Current.Name) -cmatch ('^' + [regex]::Escape($L.replyButton) + '(?:\s*[\(\[][^\]\)]{1,16}[\)\]])?$')))
    Assert-Ready (Invoke-El $button)
}

function Select-NoteFolder([string]$name) {
    $tab = Wait-ReplyState { $main.FindFirst($TS::Descendants,(New-Cond $AE::NameProperty $name)) }
    $pattern = $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
    if (!$pattern.Current.IsSelected) {
        $pattern.Select()
        Start-Sleep -Milliseconds 230
    }
    $null = Wait-ReplyState { $pattern.Current.IsSelected }
}

function Confirm-Folder([string]$name) {
    $tab = Get-OnlyElement $main $AE::NameProperty $name
    Assert-Ready ($tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected)
}

function Get-ExpectedInboxRow {
    # Bound scrolling even for an old ID. Do not open neighbouring messages.
    $row = Get-VisibleNoteRow $main $note.id
    $limit = $clock.Elapsed.TotalSeconds + 16
    foreach ($up in $true,$false) {
        while (!$row -and $clock.Elapsed.TotalSeconds -lt $limit) {
            if (!(Move-NoteList $main -Up:$up)) { break }
            $row = Get-VisibleNoteRow $main $note.id
        }
    }
    Assert-Ready ($row -and $row.Current.AutomationId -ceq $note.id)
    return $row
}

# Fetch properties in a single UI Automation call per check. Each call
# takes a fresh snapshot, including the final check after editing the body.
function Get-ComposerElements($root, [switch]$IncludeBounds) {
    $cache = [System.Windows.Automation.CacheRequest]::new()
    if ($IncludeBounds) { $cache.Add($AE::BoundingRectangleProperty) }
    else { $cache.Add($AE::ClassNameProperty) }
    $cache.Add($AE::ControlTypeProperty)
    $cache.Add($AE::NameProperty)
    $context = $cache.Activate()
    try {
        $root.FindAll($TS::Descendants,[System.Windows.Automation.Condition]::TrueCondition)
    } finally { $context.Dispose() }
}

function Resolve-ReplyRequest($data) {
    Assert-Ready ($data -is [Collections.IDictionary])
    foreach ($flag in 'autoSend','compose') {
        Assert-Ready (!$data.Contains($flag) -or $data[$flag] -is [bool])
    }
    $auto = $data.autoSend -is [bool] -and $data.autoSend
    $isNew = $data.compose -is [bool] -and $data.compose
    $src = $data.note
    Assert-Ready ($data.body -is [string] -and $data.body.Trim() -and $data.body.Length -le 20000 -and
        !$data.body.Contains([char]0) -and $data.collector -is [string])
    if ($isNew) {
        Assert-Ready ($data.subject -is [string] -and $data.subject.Trim() -and $data.subject -notmatch '[\x00-\x1f]')
        $src = @{}
    } else {
        Assert-Ready ($src -is [Collections.IDictionary])
        foreach ($part in $src.id,$src.title,$src.sender,$src.datetime,$src.body) {
            Assert-Ready ($part -is [string] -and $part.Trim() -and !$part.Contains([char]0))
        }
        Assert-Ready ($src.id -match '^[a-z0-9_-]{1,128}$' -and $src.title -notmatch '[\r\n]' -and
            $src.sender -notmatch '[\r\n]' -and (!$src.org -or $src.org -is [string]))
    }
    $people = @()
    if ($data.Contains('recipients')) {
        Assert-Ready ($data.recipients -is [array] -and !$data.Contains('recipient') -and !$data.Contains('organization'))
        $people = $data.recipients
    } else {
        Assert-Ready (!$auto)
        if ($isNew) { $people = @(@{name=$data.recipient;org=[string]$data.organization}) }
    }
    Assert-Ready (!$isNew -or $people.Count -gt 0)
    $seen = @{}
    foreach ($p in $people) {
        Assert-Ready ($p -is [Collections.IDictionary] -and $p.name -is [string] -and $p.org -is [string] -and
            $p.name.Trim() -and $p.name -notmatch '[\x00-\x1f,;]' -and $p.org -notmatch '[\x00-\x1f]')
        if ($p.name -ceq '나에게') { Assert-Ready ($isNew -and !$p.org) }
        else { Assert-Ready ($p.org.Trim()) }
        $key = $p.name + [char]0 + $p.org
        Assert-Ready (!$seen.Contains($key))
        $seen[$key] = $true
    }
    $files = @()
    if ($data.Contains('attachments')) {
        Assert-Ready ($data.attachments -is [array] -and !$data.Contains('attachment') -and !$data.Contains('sha256'))
        $files = $data.attachments
    } else {
        Assert-Ready (!$auto -and $data.attachment -is [string])
        if ($data.attachment) { $files = @(@{path=$data.attachment;sha256=$data.sha256}) }
    }
    $names = @{}
    foreach ($f in $files) {
        Assert-Ready ($f -is [Collections.IDictionary] -and $f.path -is [string] -and
            $f.path -match '^[A-Za-z]:[\\/][^:"\x00-\x1f]+$' -and $f.path.Length -lt 1024 -and
            [IO.Path]::GetFullPath($f.path) -ceq $f.path -and $f.sha256 -is [string] -and $f.sha256 -match '^[0-9a-f]{64}$')
        if ($f.Contains('size')) { Assert-Ready (($f.size -is [long] -or $f.size -is [int]) -and $f.size -gt 0) }
        $f.leaf = [IO.Path]::GetFileName($f.path)
        Assert-Ready ($f.leaf -and !$names.Contains($f.leaf))
        $names[$f.leaf] = $true
    }
    return @{auto=$auto;isNew=$isNew;files=$files;people=$people;source=$src}
}

function Lock-ReplyFiles($files) {
    foreach ($f in $files) {
        $path = $f.path
        Assert-Ready ([IO.File]::Exists($path) -and !([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint))
        $stream = [IO.File]::Open($path,'Open','Read','Read')
        $script:lockedFiles.Add($stream)
        Assert-Ready ($stream.Length -gt 0 -and (!$f.Contains('size') -or $stream.Length -eq $f.size) -and
            (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -eq $f.sha256)
    }
}

function Confirm-People($actual, $wanted) {
    Assert-Ready ($actual.Count -eq $wanted.Count)
    $identities=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($who in $actual) {
        if (!$identities.Add($who.name + [char]0 + $who.org)) { throw 'unverified' }
    }
    foreach ($who in $wanted) {
        if (!$identities.Remove($who.name + [char]0 + $who.org)) { throw 'unverified' }
    }
}

function Get-RecipientPairs($elements) {
    $lists = @($elements | Where-Object { $_.Cached.ClassName -match 'recipientDetailList' })
    $selected = @($elements | Where-Object { $_.Cached.ClassName -match '\bitem (?:to|cc|bcc) selected\b' })
    $seen = 0
    foreach ($list in $lists) {
        $items = @(Get-ComposerElements $list)
        $labels = @($items | Where-Object { $_.Cached.ControlType -eq $CT::Text } | ForEach-Object { Norm $_.Cached.Name })
        $count = @($items | Where-Object { $_.Cached.ClassName -match '\bitem to selected\b' }).Count
        $seen += $count
        Assert-Ready ($count -gt 0 -and $labels.Count -eq 2 * $count)
        for ($i=0; $i -lt $labels.Count; $i+=2) {
            Assert-Ready ($labels[$i] -and $labels[$i+1])
            @{name=$labels[$i];org=$labels[$i+1]}
        }
    }
    Assert-Ready ($seen -eq $selected.Count)
}

function Resolve-OriginalRecipient($pairs,$sender,$school) {
    # This is only the chip populated by Brity's native Reply for the verified
    # source row. Keep the entire chip for all subsequent comparisons.
    Assert-Ready ($pairs.Count -eq 1 -and $sender -and $school -and $pairs[0].name -ceq $sender)
    $org=$pairs[0].org
    Assert-Ready ($org -and ($org -ceq $school -or $org.EndsWith(' / '+$school,[StringComparison]::Ordinal)))
    return $pairs[0]
}

function Confirm-ComposerPeople($compose, $wanted) {
    Assert-Ready (!(Get-ValuePattern (Get-ReplyField $compose 'recipientSearchInputId')).Current.Value)
    Confirm-People @(Get-RecipientPairs (Get-ComposerElements $compose)) $wanted
}

function Get-PersonFromLabels($labels) {
    if ($labels.Count -notin @(2,3) -or !$labels[0] -or !$labels[1]) { return }
    if ($labels.Count -eq 3 -and !$labels[2]) { return }
    return @{name=$labels[0];org=($labels[1..($labels.Count-1)] -join ' / ')}
}

function Get-MenuRows($root) {
    # Get labels in one UIA roundtrip for all rendered rows, including nested
    # title groups. Do not use list positions or the previous row after a change.
    $cache = [System.Windows.Automation.CacheRequest]::new()
    $cache.TreeScope = $TS::Subtree
    $cache.Add($AE::ClassNameProperty)
    $cache.Add($AE::ControlTypeProperty)
    $cache.Add($AE::NameProperty)
    $cache.Add($AE::IsOffscreenProperty)
    $scope = $cache.Activate()
    try {
        $rows = $root.FindAll($TS::Descendants,(New-Cond $AE::ControlTypeProperty $CT::ListItem))
    } finally { $scope.Dispose() }
    foreach ($row in $rows) {
        $labels = @()
        $stack = [Collections.Generic.Stack[object]]::new()
        $stack.Push($row)
        while ($stack.Count) {
            $node = $stack.Pop()
            if ($node.Cached.ControlType -eq $CT::Text) { $labels += (Norm $node.Cached.Name) }
            $children = $node.CachedChildren
            for ($i=$children.Count-1; $i -ge 0; $i--) { $stack.Push($children[$i]) }
        }
        $identity = Get-PersonFromLabels $labels
        $selected = $row.Cached.ClassName -match '\bselected\b'
        if ($selected) { Assert-Ready $identity }
        if ($identity) {
            @{name=$identity.name;org=$identity.org;row=$row;selected=$selected;visible=!$row.Cached.IsOffscreen}
        }
    }
}

function Get-MatchingRows($rows,$people) {
    $lookup=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    foreach ($row in $rows) {
        $key=$row.name + [char]0 + $row.org
        if (!$lookup.TryAdd($key,$row)) { $lookup[$key]=$null }
    }
    foreach ($person in $people) {
        $key=$person.name + [char]0 + $person.org
        if (!$lookup.ContainsKey($key)) { continue }
        $hit=$lookup[$key]
        if (!$hit) { throw 'unverified' }
        if ($hit.visible) { $hit }
    }
}

function Select-MenuRow($candidate) {
    $row=$candidate.row
    Assert-Ready ($row.Current.ProcessId -eq $brityPid -and !$row.Current.IsOffscreen -and
        $row.Current.IsEnabled -and $row.Current.ClassName -notmatch '\bselected\b')
    Assert-Ready (Invoke-El $row)
}

function Add-VisibleRecipients($compose,$people,$existing) {
    if (!$people.Count) { return }
    Confirm-ComposerPeople $compose $existing
    $field = Get-ValuePattern (Get-ReplyField $compose 'recipientSearchInputId')
    # Clearing an uncommitted query exposes Brity's multi-select popup.
    $field.SetValue($people[0].name)
    $field.SetValue('')
    $null = Wait-ReplyState { !$field.Current.Value } 2 20
    $deadline = $clock.ElapsedMilliseconds + 700
    do {
        $add=$compose.FindFirst($TS::Descendants,(New-Cond $AE::NameProperty '추가'))
        if ($add) { break }
        Start-Sleep -Milliseconds 35
    } while ($clock.ElapsedMilliseconds -lt $deadline)
    if (!$add) { return }
    $menu=[System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($add)
    Assert-Ready (!$field.Current.Value -and $add.Current.ControlType -eq $CT::Button -and
        $menu.Current.ClassName -match 'base-Popper-root' -and $menu.Current.ProcessId -eq $brityPid)
    $rows=@(Get-MenuRows $menu)
    Assert-Ready (!($rows | Where-Object selected))
    $targets=@(Get-MatchingRows $rows $people)
    if (!$targets.Count) {
        $cancel=Get-OnlyElement $menu $AE::NameProperty '취소'
        Assert-Ready ($cancel.Current.ControlType -eq $CT::Button -and (Invoke-El $cancel))
        return
    }
    foreach ($target in $targets) { Select-MenuRow $target }
    $selected=@(Wait-ReplyState {
        $marked=@(Get-MenuRows $menu | Where-Object selected)
        if ($marked.Count -ge $targets.Count) { return $marked }
    } 3 40)
    Confirm-People $selected $targets
    Confirm-Window $compose
    Assert-Ready (!$field.Current.Value -and $add.Current.Name -ceq '추가' -and $add.Current.IsEnabled -and
        !$add.Current.IsOffscreen -and $add.Current.ProcessId -eq $brityPid -and (Invoke-El $add))
    $now=@(Wait-ReplyState {
        $chips=@(Get-RecipientPairs (Get-ComposerElements $compose))
        if ($chips.Count -ge ($existing.Count+$targets.Count)) { return $chips }
    } 4 45)
    Confirm-People $now ($existing+$targets)
    foreach ($target in $targets) { @{name=$target.name;org=$target.org} }
}

function Add-Recipient($compose, $person, $existing) {
    Confirm-ComposerPeople $compose $existing
    $field = Get-ValuePattern (Get-ReplyField $compose 'recipientSearchInputId')
    $self = $person.name -ceq '나에게'
    if ($self) {
        $me = Get-ReplyField $compose 'recipientAddMeButtonId'
        Assert-Ready ($me.Current.Name -ceq '나에게')
        Invoke-PreparationButton $me
    } else {
        $field.SetValue($person.name)
        $null = Wait-ReplyState { $field.Current.Value -ceq $person.name } 2 20
        $deadline = $clock.ElapsedMilliseconds + 3500
        $chosen=$false
        do {
            if (!$field.Current.Value) { break }
            Assert-Ready ($field.Current.Value -ceq $person.name)
            $hits = @(Get-MatchingRows @(Get-MenuRows $compose) @($person))
            # A transient multi-select popup also contains list items. Wait
            # until the individual result has replaced it before invoking.
            if ($hits.Count -eq 1 -and !$compose.FindFirst($TS::Descendants,(New-Cond $AE::NameProperty '추가'))) {
                Assert-Ready ($field.Current.Value -ceq $person.name)
                Select-MenuRow $hits[0]
                $chosen=$true
                break
            }
            Start-Sleep -Milliseconds 45
        } while ($clock.ElapsedMilliseconds -lt $deadline)
        if ($auto) { Assert-Ready $chosen }
    }
    $limit = if ($auto) { 6 } else { 40 }
    $now = @(Wait-ReplyState {
        if (!$field.Current.Value) {
            $found = @(Get-RecipientPairs (Get-ComposerElements $compose))
            if ($found.Count -gt $existing.Count) { return $found }
        }
    } $limit 45)
    if ($self) {
        $added = @($now | Where-Object {
            $candidate = $_
            !($existing | Where-Object { $_.name -ceq $candidate.name -and $_.org -ceq $candidate.org })
        })
        Assert-Ready ($added.Count -eq 1)
        $person = $added[0]
    }
    Confirm-People $now ($existing + @($person))
    return $person
}

function Get-UploadLabels($compose) {
    Get-ComposerElements $compose |
        ForEach-Object { if ($_.Cached.Name -match '\s(?:[KMGT]?B|bytes?) 선택$') { $_.Cached.Name } }
}

function Confirm-UploadLabels($labels, $files) {
    Assert-Ready ($labels.Count -eq $files.Count)
    foreach ($f in $files) {
        $expected = '^' + [regex]::Escape($f.leaf) + ' ([0-9.,]+ [KMGT]?B) 선택$'
        $hits = @($labels | Where-Object { $_ -cmatch $expected })
        Assert-Ready ($hits.Count -eq 1 -and $hits[0] -cmatch $expected)
        $display = $Matches[1]
        if ($f.display) { Assert-Ready ($f.display -ceq $display) }
        else { $f.display = $display }
    }
}

function Add-ReplyFile($compose, [string]$path, $batch) {
    # Only the empty file-name field of a file picker owned by this exact
    # composer can be filled. The only dialog action permitted here is Open.
    $handle = [IntPtr]$compose.Current.NativeWindowHandle
    Assert-Ready ([ReplyPicker]::OwnedBy($handle) -eq [IntPtr]::Zero)
    $button = Get-ReplyField $compose 'dm-attach-button'
    Assert-Ready ($button.Current.Name -ceq '첨부파일 업로드')
    Invoke-PreparationButton $button
    Assert-Ready ([ReplyPicker]::Choose($handle,$path) -ge 0)
    $labels = @(Wait-ReplyState {
        $uploaded = @(Get-UploadLabels $compose)
        if ($uploaded.Count -ge $batch.Count) { return $uploaded }
    } 12)
    Confirm-UploadLabels $labels $batch
}

function Confirm-SentPeople([string]$line, $wanted) {
    # "이름 외 2명" does not identify the recipients. Never infer them from the count.
    Assert-Ready ($line -and $line -notmatch '외\s*\d+')
    $names = @($line -split '[,;]' | ForEach-Object { $_.Trim() })
    Assert-Ready ($names.Count -eq $wanted.Count)
    foreach ($person in $wanted) {
        Assert-Ready (@($names | Where-Object { $_ -ceq $person.name }).Count -eq 1)
    }
}

function Confirm-SentFiles($texts, $downloadNames, $files) {
    $sizes = @($texts | Where-Object { $_ -cmatch '^[0-9.,]+ [KMGT]?B$' })
    Assert-Ready ($sizes.Count -eq $files.Count -and (!$downloadNames.Count -or $downloadNames.Count -eq $files.Count))
    foreach ($f in $files) {
        if ($downloadNames.Count) {
            Assert-Ready (@($downloadNames | Where-Object { $_ -ceq $f.leaf }).Count -eq 1)
        }
        $indices = @(for ($i=0; $i -lt $texts.Count; $i++) { if ($texts[$i] -ceq $f.leaf) { $i } })
        # Sent may expose only Text for a file; match each size to its own file.
        if ($files.Count -eq 1 -and $downloadNames.Count) { Assert-Ready ($sizes[0] -ceq $f.display) }
        else { Assert-Ready ($indices.Count -eq 1 -and $texts[$indices[0]+1] -ceq $f.display) }
    }
}

# Brity can show a separate total size above the download buttons. The
# filename belongs to the button, not to a Text node. Match within each row.
function Confirm-SentRows($buttons, $sizes, $files) {
    Assert-Ready ($buttons.Count -eq $files.Count -and $sizes.Count -in @($files.Count,($files.Count+1)))
    $claimed=@()
    foreach ($file in $files) {
        $matchesHere=@($buttons | Where-Object { $_.name -ceq $file.leaf })
        Assert-Ready ($matchesHere.Count -eq 1)
        $btn=$matchesHere[0]
        Assert-Ready ($btn.height -gt 0)
        $row=@($sizes | Where-Object { $_.center -gt $btn.top -and $_.center -lt ($btn.top+$btn.height) })
        Assert-Ready ($row.Count -eq 1 -and $row[0].display -ceq $file.display -and $row[0].center -notin $claimed)
        $claimed+=$row[0].center
    }
    if ($sizes.Count -gt $files.Count) {
        $other=@($sizes | Where-Object { $_.center -notin $claimed })
        Assert-Ready ($other.Count -eq 1 -and $other[0].center -lt ($buttons.top|Measure-Object -Minimum).Minimum)
    }
}

function Assert-BrityWindows($allowed) {
    foreach ($w in Get-BrityWindows) {
        Assert-Ready ($w.Current.NativeWindowHandle -in $allowed)
    }
}

function Confirm-Window($compose) {
    $windows = @(Get-ComposeHandles)
    Assert-Ready ($windows.Count -eq 1 -and $windows[0] -eq $handle -and $compose.Current.NativeWindowHandle -eq $handle.ToInt32() -and
        $compose.Current.ProcessId -eq $brityPid -and $compose.Current.IsEnabled -and !$compose.Current.IsOffscreen)
}

function Confirm-Draft {
    Confirm-Window $compose
    $field = Get-ReplyField $compose 'cafe-note-contents'
    $rendered = $field.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText(-1)
    Assert-Ready ((Normalize-Body $rendered) -ceq $fullBody -and (Normalize-Body (Get-ValuePattern $field).Current.Value) -ceq $fullBody -and
        (Get-ValuePattern (Get-ReplyField $compose 'dm-subject-input')).Current.Value -ceq $subject)
    Confirm-ComposerPeople $compose $wanted
    Confirm-UploadLabels @(Get-UploadLabels $compose) $files
}

function Test-ConfirmationText([string]$text) {
    return ($text.Trim() -cmatch '^(?:쪽지(?:를)?\s*)?(?:보내|전송하|발송하|발신하)시겠습니까\s*\?$')
}

function Invoke-ApprovedDelivery {
    Assert-Ready (!$script:attempted -and $auto -is [bool] -and $auto -and $request.autoSend -is [bool] -and $request.autoSend)
    $ui = @(Get-ComposerElements $compose)
    $buttons = @($ui | Where-Object { $_.Cached.ControlType -eq $CT::Button })
    $send = @($buttons | Where-Object { $_.Cached.Name -ceq '보내기' })
    Assert-Ready ($send.Count -eq 1 -and !($buttons | Where-Object { $_.Cached.Name -cin @('확인','예') }))
    Assert-Ready (!($ui | Where-Object { $_.Cached.ControlType -eq $CT::Text -and (Test-ConfirmationText $_.Cached.Name) }))
    Confirm-Draft
    Assert-BrityWindows @($main.Current.NativeWindowHandle, $handle.ToInt32())
    $button = $send[0]
    Assert-Ready ($button.Current.Name -ceq '보내기' -and $button.Current.ProcessId -eq $brityPid -and
        $button.Current.IsEnabled -and !$button.Current.IsOffscreen)
    Assert-Ready (!$script:attempted)
    $script:attempted = $true
    Assert-Ready (Invoke-El $button)
    # There is at most one confirmation. A changed/unknown modal is left untouched.
    $null = Wait-ReplyState {
        $windows = @(Get-ComposeHandles)
        if (!$windows.Count) { return $true }
        Confirm-Window $compose
        $dialog = @(Get-ComposerElements $compose)
        $yes = @($dialog | Where-Object { $_.Cached.ControlType -eq $CT::Button -and $_.Cached.Name -cin @('확인','예') })
        if (!$yes.Count) { return }
        $prompts = @($dialog | Where-Object { $_.Cached.ControlType -eq $CT::Text -and (Test-ConfirmationText $_.Cached.Name) })
        Assert-Ready ($yes.Count -eq 1 -and $prompts.Count -eq 1 -and $yes[0].Current.IsEnabled -and
            !$yes[0].Current.IsOffscreen -and !$prompts[0].Current.IsOffscreen -and
            $yes[0].Current.ProcessId -eq $brityPid -and $yes[0].Current.Name -cin @('확인','예') -and
            (Test-ConfirmationText $prompts[0].Current.Name))
        # An unrelated warning cannot be accepted in place of a send confirmation.
        $newText = @($dialog | Where-Object { $_.Cached.ControlType -eq $CT::Text -and $_.Cached.Name.Trim() -and
            $_.Cached.Name -cne '보내기 close' -and $_.Cached.Name -cnotin $ui.Cached.Name -and !(Test-ConfirmationText $_.Cached.Name) })
        Assert-Ready ($newText.Count -eq 0)
        Assert-Ready (Invoke-El $yes[0])
        return $true
    } 6 80
}

function Test-SentBody([string]$sentText,[string]$draftText,[string]$originalQuote) {
    $actual = Normalize-Body $sentText
    if ($actual -ceq $draftText) { return $true }
    # Brity removes one empty separator line immediately before the native quote.
    # Match every other character, including blank lines within the reply.
    if (!$originalQuote) { return $false }
    $boundary = "`n`n" + $originalQuote
    if (!$draftText.EndsWith($boundary,[StringComparison]::Ordinal)) { return $false }
    return $actual -ceq ($draftText.Substring(0,$draftText.Length-$boundary.Length) + "`n" + $originalQuote)
}

function Invoke-DeliveryOnce {
    try { $null = Invoke-ApprovedDelivery }
    catch {
        # Closing the composer can invalidate the confirmation control during
        # Invoke. Never click again. Only a verified sent row can finish the task.
        if (!$script:attempted) { throw }
        # An invoked confirmation can disappear before the window closes.
        # Wait briefly without invoking any control. If still open, stop.
        $null = Wait-ReplyState { @(Get-ComposeHandles).Count -eq 0 } 2 160
    }
}

function Find-NewSentRow($rows, $state) {
    # Restrict every pass to the same interval above the original first row.
    # Once a candidate has been seen, its replacement is never proof.
    $candidate = $null
    $anchored = $false
    foreach ($row in $rows) {
        $key = $row.Current.AutomationId
        if ($key -ceq $oldTop) { $anchored = $true; break }
        if (!$row.Current.Name.Contains($subject)) { continue }
        if ($candidate -or $key -notmatch '^[a-z0-9_-]{1,128}$' -or $key -ceq $note.id -or
            $key -cin $previous -or ($state.id -and $state.id -cne $key)) {
            $state.ambiguous = $true
            return
        }
        $candidate = $row
    }
    if ($anchored -and $candidate) {
        $state.id = $candidate.Current.AutomationId
        return $candidate
    }
}

function Read-SentProof {
    # Retry only the read side of delivery. Do not construct another draft,
    # switch back to the inbox, or replace the original baseline/ready time.
    $state = @{ id=''; ambiguous=$false; opened=$false }
    $end = [math]::Min(149, $clock.Elapsed.TotalSeconds + 26)
    for ($pass=0; $pass -lt 3; $pass++) {
        if ($clock.Elapsed.TotalSeconds -ge $end) { break }
        Assert-Ready (!$state.ambiguous -and !(Get-ComposeHandles))
        try {
            if (!$state.opened) { Select-NoteFolder '보낸 쪽지함' }
            Confirm-Folder '보낸 쪽지함'
            $entry = Wait-ReplyState {
                if ($state.ambiguous -or $clock.Elapsed.TotalSeconds -ge $end) { throw 'unverified' }
                Find-NewSentRow @(Get-NoteRows $main) $state
            } 6 210
            Assert-Ready (!$state.ambiguous -and $entry.Current.AutomationId -ceq $state.id)
            Confirm-Folder '보낸 쪽지함'
            if (!$state.opened) {
                # Some versions invalidate the UIA row during Invoke, so never
                # repeat the click after a possible first invocation.
                $state.opened = $true
                Assert-Ready (Open-NoteRow $entry)
            }
            $proof = Wait-ReplyState {
                if ($state.ambiguous -or $clock.Elapsed.TotalSeconds -ge $end) { throw 'unverified' }
                $detail = Read-Detail $main
                if (!$detail -or $detail.title -cne (Norm $subject) -or !(Test-SentBody $detail.body $fullBody $quote)) { return }
                try { $checked = Get-VerifiedDetail $detail $state.id } catch { return }
                # A second same-subject delivery may have arrived while the
                # document or the attachment bounds were still loading.
                $same = Find-NewSentRow @(Get-NoteRows $main) $state
                if ($same -and !$state.ambiguous -and $checked.status -ceq 'verified' -and
                    $checked.sentId -ceq $state.id) { return $checked }
            } 5 160
            return $proof
        } catch {
            if ($state.ambiguous -or $pass -eq 2) { throw 'unverified' }
            Start-Sleep -Milliseconds (250 * ($pass + 1))
        }
    }
    throw 'unverified'
}

function Get-VerifiedDetail($sent,$sentKey) {
    Confirm-Folder '보낸 쪽지함'
    Confirm-SentPeople (Norm $sent.recipients) $wanted
    $selected = @(Get-NoteRows $main | Where-Object {
        $_.Current.AutomationId -ceq $sentKey -and $_.Current.Name.Contains($subject)
    })
    Assert-Ready ($selected.Count -eq 1)
    $selection = $null
    if ($selected[0].TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$selection)) {
        Assert-Ready $selection.Current.IsSelected
    }
    $when = [datetime]::ParseExact($sent.datetime, [string[]]@('yyyy-MM-dd HH:mm','yyyy-MM-dd HH:mm:ss'),
        [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeLocal)
    $stamp = $when.ToUniversalTime()
    Assert-Ready ($stamp -ge $readyAt.AddMinutes(-1) -and $stamp -le [datetime]::UtcNow.AddSeconds(5))
    # Read labels and positions in the same accessibility snapshot.
    $nodes = @(Get-ComposerElements $sent.group -IncludeBounds)
    $texts = @($nodes | Where-Object { $_.Cached.ControlType -eq $CT::Text })
    if ($files.Count -gt 0 -and $sent.files.Count -gt 0) {
        $prefix = $L.downloadPrefix + ' '
        $buttons = @(foreach ($button in $nodes) {
            if ($button.Cached.ControlType -eq $CT::Button -and $button.Cached.Name.StartsWith($prefix)) {
                $rect=$button.Cached.BoundingRectangle
                @{name=$button.Cached.Name.Substring($prefix.Length);top=$rect.Top;height=$rect.Height}
            }
        })
        $sizes = @(foreach ($node in $texts) {
            if ($node.Cached.Name -cmatch '^[0-9.,]+ [KMGT]?B$') {
                $rect=$node.Cached.BoundingRectangle
                Assert-Ready ($rect.Height -gt 0)
                @{display=$node.Cached.Name;center=($rect.Top+$rect.Height/2)}
            }
        })
        Confirm-SentRows $buttons $sizes $files
    } else { Confirm-SentFiles @($texts | ForEach-Object { $_.Cached.Name }) $sent.files $files }
    return @{status='verified';sentId=$sentKey;sentAt=$stamp.ToString('o')}
}

function Initialize-ReplyPicker {
    if ('ReplyPicker' -as [type]) { return }
        Add-Type -TypeDefinition @'
using System;using System.Runtime.InteropServices;using System.Text;public class ReplyPicker{
[DllImport("user32.dll", CharSet=CharSet.Unicode)]public static extern IntPtr SendMessage(IntPtr h,int m,int wp,string lp);
[DllImport("user32.dll", CharSet=CharSet.Unicode,EntryPoint="SendMessageW")]public static extern IntPtr Read(IntPtr h,int m,int wp,StringBuilder lp);
[DllImport("user32.dll")]public static extern bool PostMessage(IntPtr h,int m,int wp,int lp);
[DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, int kind);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr p, IntPtr prev, string cls, string title);
[DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr hwnd);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
[DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder str,int max);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder str,int max);
delegate bool Cb(IntPtr h,IntPtr param);
[DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h,Cb cb,IntPtr param);
    public static IntPtr OwnedBy(IntPtr owner) {
        IntPtr h=IntPtr.Zero, match=IntPtr.Zero;
        while((h=FindWindowEx(IntPtr.Zero,h,"#32770","열기"))!=IntPtr.Zero) {
            if(GetWindow(h,4)!=owner || !IsWindowVisible(h)) continue;
            if(match!=IntPtr.Zero) throw new InvalidOperationException();
            match=h;
        }
        return match;
    }

public static long Choose(IntPtr owner,string file){
    if (file.Length > 16000) throw new ArgumentException();
    var sw=System.Diagnostics.Stopwatch.StartNew();
    while(sw.ElapsedMilliseconds<5000){
        System.Threading.Thread.Sleep(6);
        IntPtr h=IntPtr.Zero;
        while((h=FindWindowEx(IntPtr.Zero,h,"#32770","열기"))!=IntPtr.Zero){
            if(GetWindow(h,4)!=owner || !IsWindowVisible(h))continue;
            var edit=IntPtr.Zero;
            var ok=IntPtr.Zero;
            var buf=new StringBuilder(16384);
            EnumChildWindows(h,(c,x)=>{
                var id=GetDlgCtrlID(c);
                if((id==1148||id==1) && IsWindowVisible(c) && IsWindowEnabled(c)){
                    GetClassName(c,buf,16384);
                    if(id==1148 && buf.ToString()=="Edit") edit=c;
                    if(id==1 && buf.ToString()=="Button"){
                        GetWindowText(c,buf,16384);
                        if(buf.ToString().StartsWith("열기"))ok=c;
                    }
                }
                return true;
            },IntPtr.Zero);
            if(edit==IntPtr.Zero || ok==IntPtr.Zero)continue;
            if(SendMessage(edit,14,0,null)!=IntPtr.Zero)throw new Exception("not blank");
            SendMessage(edit,12,0,file);
            Read(edit,13,16384,buf);
            if(file!=buf.ToString() || GetWindow(h,4)!=owner || !IsWindowVisible(h) || !IsWindowEnabled(ok) || !PostMessage(ok,245,0,0))throw new Exception("not chosen");
            return sw.ElapsedMilliseconds;
        }
    }
    return -1;
}

}
'@
}

function Start-PreparedReply([string]$raw) {
    Assert-Ready ($raw.Length -le 524288)
    $request = ConvertFrom-Json -InputObject $raw -AsHashtable -Depth 6
    $plan = Resolve-ReplyRequest $request
    $newMessage = $plan.isNew
    $auto = $plan.auto
    $files = $plan.files
    $note = $plan.source
    $collector = Confirm-CollectorPath $request.collector
    $script:stage = 'files'
    Lock-ReplyFiles $files
    if (!$WarmCollector) { . $collector -FunctionsOnly }
    else { Assert-Ready ($collector -ceq $preparedPath) }
    if ($files.Count) { Initialize-ReplyPicker }
    $script:stage = 'window'
    $main = Get-AppWindow -MainOnly
    Assert-Ready ($main -and @(Get-ComposeHandles).Count -eq 0)
    $brityPid = $main.Current.ProcessId
    Assert-Ready ((Get-Process -Id $brityPid).ProcessName -eq 'BrityMessenger')
    $script:guard = [Threading.Mutex]::new($false, "Local\BrityCalendarCompose-$brityPid")
    $script:ownsGuard = $script:guard.WaitOne(0)
    Assert-Ready $script:ownsGuard
    Assert-BrityWindows @($main.Current.NativeWindowHandle)
    if (!$main.FindFirst($TS::Descendants,(New-Cond $AE::NameProperty '쪽지 쓰기'))) {
        Invoke-PreparationButton (Get-OnlyElement $main $AE::NameProperty '쪽지 메뉴')
    }
    if (!$newMessage -or $auto) {
        $script:stage = 'sent-baseline'
        Select-NoteFolder '보낸 쪽지함'
        $previous = @(Wait-ReplyState { Get-NoteRows $main | ForEach-Object { $_.Current.AutomationId } })
        $oldTop = $previous[0]
        Assert-Ready ($oldTop -match '^[a-z0-9_-]{1,128}$')
        Confirm-Folder '보낸 쪽지함'
    }
    $script:stage = 'source'
    if ($newMessage) {
        $write = Wait-ReplyState { $main.FindFirst($TS::Descendants,(New-Cond $AE::NameProperty '쪽지 쓰기')) }
        Assert-Ready (@(Get-ComposeHandles).Count -eq 0)
        Invoke-PreparationButton $write
    } else {
        Select-NoteFolder '받은 쪽지함'
        $row = Get-ExpectedInboxRow
        Confirm-Folder '받은 쪽지함'
        $original = Normalize-Body $note.body
        $visible = Read-Detail $main
        # A self-addressed note can have identical sent and received headers.
        # Brity may leave the sent detail visible after the inbox tab is active.
        if (!(Test-NoteHeader $visible $note) -or (Normalize-Body $visible.body) -cne $original -or
            !(Find-EnabledReplyButton $main $visible.group)) {
            Assert-Ready (Open-NoteRow $row)
        }
        # Switching folders can restore the last selection just after the click,
        # toggling the pane closed. Reopen only that exact row if it is blank.
        $reopen = @{ at = $clock.ElapsedMilliseconds + 950 }
        $source = Wait-ReplyState {
            $detail = Read-Detail $main
            if ((Test-NoteHeader $detail $note) -and (Normalize-Body $detail.body) -ceq $original -and
                (Find-EnabledReplyButton $main $detail.group)) { return $detail }
            if (!$detail -and $reopen.at -and $clock.ElapsedMilliseconds -gt $reopen.at) {
                $reopen.at = 0
                Confirm-Folder '받은 쪽지함'
                $same = Get-VisibleNoteRow $main $note.id
                Assert-Ready ($same -and $same.Current.AutomationId -ceq $note.id -and !(Read-Detail $main))
                Assert-Ready (Open-NoteRow $same)
            }
        }
        $target = Find-EnabledReplyButton $main $source.group
        Assert-Ready ($target -and @(Get-ComposeHandles).Count -eq 0)
        Confirm-Folder '받은 쪽지함'
        $detail = Read-Detail $main
        Assert-Ready ((Test-NoteHeader $detail $note) -and (Normalize-Body $detail.body) -ceq $original)
        Assert-Ready (!$note.org -or (Norm $source.org) -ceq (Norm $note.org))
        Assert-Ready ((Norm $detail.org) -ceq (Norm $source.org))
        Invoke-PreparationButton $target
    }
    $handle = Wait-ReplyState {
        $windows = @(Get-ComposeHandles)
        Assert-Ready ($windows.Count -le 1)
        if ($windows.Count) { return $windows[0] }
    }
    $compose = $AE::FromHandle($handle)
    Assert-Ready ($compose.Current.ProcessId -eq $brityPid)
    $script:stage = 'editor'
    # Brity can defer attaching the embedded body editor until a field has focus.
    $subjectField = Wait-ReplyState { $compose.FindFirst($TS::Descendants,(New-Cond $AE::AutomationIdProperty 'dm-subject-input')) } 12
    if (!$compose.FindFirst($TS::Descendants,(New-Cond $AE::AutomationIdProperty 'cafe-note-contents'))) {
        Confirm-Window $compose
        $subjectField.SetFocus()
    }
    $null = Wait-ReplyState { $compose.FindFirst($TS::Descendants,(New-Cond $AE::AutomationIdProperty 'cafe-note-contents')) } 15
    $bodyField = Get-ReplyField $compose 'cafe-note-contents'
    $bodyPattern = Get-ValuePattern $bodyField
    $subjectPattern = Get-ValuePattern (Get-ReplyField $compose 'dm-subject-input')
    $wanted = @()
    if ($newMessage) {
        Assert-Ready (!$subjectPattern.Current.Value -and !(Normalize-Body $bodyPattern.Current.Value))
        $quote = ''
        $subject = $request.subject
    } else {
        $quote = Wait-ReplyState {
            $v = Normalize-Body $bodyPattern.Current.Value
            $parts = $v -split "`n",6
            if ($parts.Count -eq 6 -and $parts[0] -match '^-+ .+ -+$' -and $parts[1].Trim() -and $parts[2].Trim() -and
                $parts[3].EndsWith($note.title,[StringComparison]::Ordinal) -and $parts[4].Trim() -and
                (Normalize-Body $parts[5]) -ceq $original) { return $v }
        }
        $subject = $subjectPattern.Current.Value
        Assert-Ready ($subject -match '^RE\s*:' -and ($subject -replace '^RE\s*:\s*','') -ceq $note.title)
        $script:stage = 'recipients'
        $pairs = @(Get-RecipientPairs (Get-ComposerElements $compose))
        $wanted += Resolve-OriginalRecipient $pairs (Norm $note.sender) (Norm $source.org)
    }
    $script:stage = 'recipients'
    Assert-Ready (@(Get-UploadLabels $compose).Count -eq 0)
    $named=@($plan.people | Where-Object { $_.name -cne '나에게' })
    $added=@()
    if ($named.Count -ge 2) {
        Confirm-Window $compose
        $added=@(Add-VisibleRecipients $compose $named $wanted)
        $wanted += $added
    }
    foreach ($person in $plan.people) {
        if ($added | Where-Object { $_.name -ceq $person.name -and $_.org -ceq $person.org }) { continue }
        Confirm-Window $compose
        $wanted += Add-Recipient $compose $person $wanted
    }
    Confirm-ComposerPeople $compose $wanted
    if ($newMessage) {
        Assert-Ready (!$subjectPattern.Current.Value -and !(Normalize-Body $bodyPattern.Current.Value))
        $subjectPattern.SetValue($subject)
        $null = Wait-ReplyState { $subjectPattern.Current.Value -ceq $subject }
    }
    $script:stage = 'attachments'
    $batch = @()
    # The Windows picker accepts a quoted set of files in the same folder.
    # Check each cumulative set before touching the next folder.
    foreach ($group in ($files | Group-Object { [IO.Path]::GetDirectoryName($_.path) })) {
        Confirm-Window $compose
        $batch += $group.Group
        $chosen = if ($group.Count -eq 1) { $group.Group[0].path }
                  else { ($group.Group | ForEach-Object { '"' + $_.path + '"' }) -join ' ' }
        Add-ReplyFile $compose $chosen $batch
    }
    $script:stage = 'draft'
    Confirm-ComposerPeople $compose $wanted
    Assert-Ready ((Normalize-Body $bodyPattern.Current.Value) -ceq $quote -and $subjectPattern.Current.Value -ceq $subject)
    $fullBody = Normalize-Body $request.body
    if (!$newMessage) { $fullBody += "`n`n" + $quote }
    $bodyPattern.SetValue($fullBody)
    $null = Wait-ReplyState { (Normalize-Body $bodyPattern.Current.Value) -ceq $fullBody }
    $readyAt = [datetime]::UtcNow
    if ($auto) {
        $script:stage = 'send'
        Invoke-DeliveryOnce
    } else {
        Confirm-Draft
        if ($newMessage) { return @{status='prepared'} }
    }
    $script:stage = 'receipt'
    $null = Wait-ReplyState {
        $active = @(Get-ComposeHandles)
        Assert-Ready ($active.Count -eq 0 -or ($active.Count -eq 1 -and $active[0] -eq $handle))
        return $active.Count -eq 0
    } 110 250
    $script:verifiedReceipt = Read-SentProof
}

# Load only trusted modules before the chat approval. Do not access a window,
# read a message or receive any draft bytes until the host supplies the request.
if ($WarmCollector) {
    $preparedPath=Confirm-CollectorPath $WarmCollector
    . $preparedPath -FunctionsOnly
    Initialize-ReplyPicker
}
$rawRequest = [Console]::In.ReadToEnd()
if (!$rawRequest) { exit 0 }
$clock.Restart()
$script:guard = $null
$script:stage = 'input'
$script:attempted = $false
$script:lockedFiles = [Collections.Generic.List[IO.FileStream]]::new()
$result = @{status='unverified'}
try {
    $proof = Start-PreparedReply $rawRequest 3>$null 4>$null 5>$null 6>$null
    if ($script:verifiedReceipt) { $proof = $script:verifiedReceipt }
    if ($proof -is [Collections.IDictionary] -and ($proof.status -cin @('verified','prepared')) -and $clock.Elapsed.TotalSeconds -lt 150) { $result = $proof }
} catch {
    $result = @{status='unverified';stage=$script:stage}
    if (!$script:attempted -and $script:stage -ne 'receipt') { $result = @{status='not_sent';stage=$script:stage} }
} finally {
    if ($script:guard) {
        if ($script:ownsGuard) { $script:guard.ReleaseMutex() }
        $script:guard.Dispose()
    }
    foreach ($stream in $script:lockedFiles) { $stream.Dispose() }
}
[Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))
