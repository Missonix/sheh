// Run with macOS /usr/bin/osascript -l JavaScript. Only resized JPEG bytes
// arrive on stdin. Output is limited to a face count and classifier identifiers.
ObjC.import('Vision');
ObjC.import('Foundation');
function run(argv) {
  const bytes=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const handler=$.VNImageRequestHandler.alloc.initWithDataOptions(bytes,$.NSDictionary.dictionary);
  const classify=$.VNClassifyImageRequest.alloc.init;
  const faces=$.VNDetectFaceRectanglesRequest.alloc.init;
  classify.usesCPUOnly=true;
  faces.usesCPUOnly=true;
  const requests=$.NSMutableArray.alloc.init;
  requests.addObject(classify);
  requests.addObject(faces);
  const originalArt=argv[0]==='original-art';
  let lettering,words,people;
  if(originalArt){
    lettering=$.VNDetectTextRectanglesRequest.alloc.init;
    words=$.VNRecognizeTextRequest.alloc.init;
    people=$.VNDetectHumanRectanglesRequest.alloc.init;
    for(const request of [lettering,words,people]){
      request.usesCPUOnly=true;
      requests.addObject(request);
    }
  }
  if(!handler.performRequestsError(requests,Ref()))return '{}';
  const labels=[];
  for(let i=0;i<Math.min(8,Number(classify.results.count));i++){
    const result=classify.results.objectAtIndex(i);
    if(result.confidence>=0.78)labels.push(ObjC.unwrap(result.identifier));
  }
  let faceCount=0;
  for(let i=0;i<Number(faces.results.count);i++){
    if(faces.results.objectAtIndex(i).confidence>=0.85)faceCount++;
  }
  const report={faceCount,labels};
  if(originalArt){
    report.facesDetected=Number(faces.results.count);
    report.textDetected=Number(lettering.results.count)+Number(words.results.count);
    report.personDetected=false;
    for(let i=0;i<Number(people.results.count);i++){
      if(people.results.objectAtIndex(i).confidence>=0.78)report.personDetected=true;
    }
  }
  return JSON.stringify(report);
}
